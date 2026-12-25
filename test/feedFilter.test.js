const test = require("node:test");
const assert = require("node:assert/strict");
const { useDatabase, createUser } = require("./helpers");
const User = require("../src/models/user");

useDatabase();

// me, and users with the given profile fields
const setup = async (profiles) => {
    const me = await createUser("Me");
    const users = [];
    for (const [i, profile] of profiles.entries()) {
        const user = await createUser("User" + i);
        // $set of exactly these fields, so that the others stay as signup left them
        await User.updateOne({ _id: user.id }, { $set: profile });
        users.push(user);
    }
    // which of the users the feed returns, as their positions in profiles
    const find = async (params, extra = "") => {
        const res = await me.agent.get("/feed?" + new URLSearchParams(params) + extra).expect(200);
        return res.body.data.map((user) => users.findIndex((other) => other.id === user._id));
    };
    return { me, users, find };
};

const named = (firstName, lastName, username) => ({ firstName, lastName, username });

test("q matches the start of a word of the name, or of the username", async () => {
    const { find } = await setup([
        named("Asha", "Verma", "asha_v"),
        named("Ravi", "Kumar Sharma", "coder99"),
        named("Mary-Jane", "Watson", "mj_w"),
        named("Élodie", "Ash", "elo")
    ]);
    const cases = [
        ["asha", [0]], ["ASH", [0, 3]], ["ver", [0]], ["sharma", [1]], ["kum", [1]], ["jane", [2]],
        ["coder", [1]], ["@coder9", [1]], ["@ash", [0, 3]], ["élo", [3]],
        // not the middle of a word or of a username
        ["sha", [1]], ["arma", []], ["erma", []], ["99", []], ["_v", []], ["oder", []],
        // every word has to match, each anywhere
        ["asha verma", [0]], ["ver ash", [0]], ["  ravi \t sharma ", [1]], ["@ravi @kum", [1]],
        ["asha kumar", []], ["kumar sharma", [1]],
        // nothing left to search for
        ["", [0, 1, 2, 3]], ["   ", [0, 1, 2, 3]], ["@", [0, 1, 2, 3]], ["a".repeat(50), []]
    ];
    for (const [q, expected] of cases) {
        assert.deepEqual(await find({ q }), expected, "q=" + q);
    }
});

test("q matches regex characters literally", async () => {
    const { find } = await setup([
        named("A.b", "(c)", "plain"),
        named("Axb", "d+e", "other"),
        named("x*", "[y]", "third"),
        named("$z", "^w|v", "back_slash")
    ]);
    const cases = [
        ["a.b", [0]], ["(c", [0]], ["d+", [1]], ["x*", [2]], ["[y]", [2]], ["$z", [3]], ["^w|v", [3]],
        [".*", []], [".", []], ["(", [0]], ["\\", []], ["a|x", []], ["(a+)+$", []], ["[", [2]]
    ];
    for (const [q, expected] of cases) {
        assert.deepEqual(await find({ q }), expected, "q=" + q);
    }
});

test("skills matches any of the whole skills, ignoring case", async () => {
    const { find } = await setup([
        { skills: ["React", "Node.js"] },
        { skills: ["React Native"] },
        { skills: ["C++", "C#"] },
        { skills: ["C", "NodeXjs", ".*"] },
        { skills: [] },
        {}
    ]);
    const cases = [
        ["react", [0]], ["REACT NATIVE", [1]], ["node.js", [0]], ["c++", [2]], ["C#", [2]], ["c", [3]],
        [".*", [3]], ["react,c#", [0, 2]], [" react , ,c++,", [0, 2]], ["nothing,react", [0]],
        ["reac", []], ["act", []], ["native", []], ["C+", []], ["(a+)+$", []], ["^React$", []], ["React|C", []],
        ["", [0, 1, 2, 3, 4, 5]], [" , ,", [0, 1, 2, 3, 4, 5]],
        ["a,".repeat(9) + "react, ,", [0]], ["a".repeat(50), []]
    ];
    for (const [skills, expected] of cases) {
        assert.deepEqual(await find({ skills }), expected, "skills=" + skills);
    }
});

test("gender and age filter, leaving out users without the field", async () => {
    const { users, find } = await setup([
        { gender: "male", age: 18 },
        { gender: "female", age: 30 },
        { gender: "others", age: 100 },
        { age: 100 },
        { gender: "male" }
    ]);
    // signup set an age, and without one a user is not in the feed at all
    await User.updateOne({ _id: users[4].id }, { $unset: { age: 1 } });
    const cases = [
        [{ gender: "male" }, [0]], [{ gender: "female" }, [1]], [{ gender: "others" }, [2]],
        [{ gender: "" }, [0, 1, 2, 3]],
        [{ minAge: 18 }, [0, 1, 2, 3]], [{ minAge: 30 }, [1, 2, 3]], [{ minAge: 31 }, [2, 3]], [{ maxAge: 100 }, [0, 1, 2, 3]],
        [{ maxAge: 30 }, [0, 1]], [{ maxAge: 18 }, [0]], [{ minAge: 30, maxAge: 30 }, [1]],
        [{ minAge: 19, maxAge: 29 }, []], [{ minAge: "", maxAge: "" }, [0, 1, 2, 3]],
        [{ minAge: "", maxAge: 20 }, [0]]
    ];
    for (const [params, expected] of cases) {
        assert.deepEqual(await find(params), expected, JSON.stringify(params));
    }
});

test("filters combine with AND, keep the exclusions and are paged", async () => {
    const match = { firstName: "Sam", gender: "female", age: 25, skills: ["Go"] };
    const { me, users, find } = await setup([
        match, match, match,
        { ...match, firstName: "Kim" },
        { ...match, gender: "male" },
        { ...match, age: 40 },
        { ...match, skills: ["Rust"] },
        // excluded: ignored, has sent a request, unverified
        match, match, { ...match, emailVerified: false }
    ]);
    await User.updateOne({ _id: me.id }, { $set: match });
    await me.agent.post("/request/send/ignored/" + users[7].id).expect(200);
    await users[8].agent.post("/request/send/interested/" + me.id).expect(200);

    const all = { q: "sam", skills: "go", gender: "female", minAge: 20, maxAge: 30 };
    assert.deepEqual(await find(all), [0, 1, 2]);
    assert.deepEqual(await find(all, "&limit=2"), [0, 1]);
    assert.deepEqual(await find(all, "&limit=2&page=2"), [2]);
    assert.deepEqual(await find(all, "&limit=2&page=3"), []);
    for (const params of [{ q: "sam" }, { skills: "go" }, { gender: "female" }, { minAge: 20 }]) {
        const found = await find(params, "&limit=50");
        assert.equal([7, 8, 9].some((i) => found.includes(i)), false);
    }

    const res = await me.agent.get("/feed?q=sam&limit=1").expect(200);
    assert.deepEqual(Object.keys(res.body), ["data"]);
    assert.ok(res.body.data[0].sprintRecord);
    assert.equal("emailId" in res.body.data[0], false);

    // without filters, and with parameters that aren't filters, nothing changes
    const unfiltered = [0, 1, 2, 3, 4, 5, 6];
    assert.deepEqual(await find({}), unfiltered);
    assert.deepEqual(await find({ q: "", skills: "", gender: "", minAge: "", maxAge: "" }), unfiltered);
    assert.deepEqual(await find({ sort: "age", "other[$ne]": "1" }), unfiltered);
});

test("invalid parameters get 400 with a message naming the problem", async () => {
    const me = await createUser("Me");
    await createUser("Al");
    const cases = [
        ["q=" + "a".repeat(51), /q can be at most 50/],
        ["skills=" + "a,".repeat(11), /skills can list at most 10/],
        ["skills=" + "a".repeat(51), /skills can be at most 50/],
        ["gender=Male", /gender must be one of/],
        ["gender=unknown", /gender must be one of/],
        ["minAge=30&maxAge=20", /minAge can't be more than maxAge/],
        ...["17", "101", "-20", "20.5", "20.0", "2e1", "0x14", "abc", "%2020", "9".repeat(400)].flatMap((age) => [
            ["minAge=" + age, /minAge must be a whole number/],
            ["maxAge=" + age, /maxAge must be a whole number/]
        ])
    ];
    for (const name of ["q", "skills", "gender", "minAge", "maxAge"]) {
        cases.push(
            [`${name}=a&${name}=b`, new RegExp(name + " can only be given once")],
            [`${name}=&${name}=`, new RegExp(name + " can only be given once")],
            [`${name}[$ne]=`, new RegExp(name + " is not valid")],
            [`${name}%5B%24regex%5D=.*`, new RegExp(name + " is not valid")],
            [`${name}[]=a`, new RegExp(name + " is not valid")],
            [`${name}=20&${name}[x]=1`, new RegExp(name + " is not valid")]
        );
    }
    cases.push(["q=a%00", /q is not valid/], ["skills=a%00", /skills is not valid/]);

    for (const [query, message] of cases) {
        const res = await me.agent.get("/feed?" + query);
        assert.equal(res.status, 400, query);
        assert.match(res.body.message, message, query);
    }
});

test("operator-like values are only text", async () => {
    const { find } = await setup([{ skills: ["Go"], gender: "male" }]);
    for (const value of ['{"$ne":null}', "$where", "' || '1'=='1"]) {
        assert.deepEqual(await find({ q: value }), []);
        assert.deepEqual(await find({ skills: value }), []);
    }
});
