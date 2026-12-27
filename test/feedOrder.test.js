const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { useDatabase, createUser, connect } = require("./helpers");
const User = require("../src/models/user");

useDatabase();

// the raw collection, so that values are stored as old documents may hold them
const store = ({ id }, fields) =>
    User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: fields });
const dropSkills = ({ id }) =>
    User.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $unset: { skills: 1 } });

// me with the first skills, and one user for each of the others. undefined: no skills field
const setup = async (mine, theirs) => {
    const me = await createUser("Me");
    const users = [];
    for (const [i, skills] of theirs.entries()) {
        users.push(await createUser("User" + i));
        await (skills === undefined ? dropSkills(users[i]) : store(users[i], { skills }));
    }
    await (mine === undefined ? dropSkills(me) : store(me, { skills: mine }));
    const get = async (query = "") => (await me.agent.get("/feed" + query).expect(200)).body.data;
    const position = (user) => users.findIndex((other) => other.id === user._id);
    // [position in theirs, sharedSkills] for each user of the feed
    const find = async (query) => (await get(query)).map((user) => [position(user), user.sharedSkills]);
    const order = async (query) => (await get(query)).map(position);
    return { me, users, get, find, order };
};

test("most skills in common come first, ties by _id, and pages neither repeat nor skip", async () => {
    const { order, find } = await setup(["Go", "React", "SQL"], [
        ["Rust"], ["go"], ["sql", "go", "react"], [], ["React", "SQL"], ["React"], undefined, null, ["GO", "Sql"]
    ]);
    const expected = [2, 4, 8, 1, 5, 0, 3, 6, 7];
    assert.deepEqual(await order(), expected);
    assert.deepEqual(await find("?limit=3"), [[2, ["sql", "go", "react"]], [4, ["React", "SQL"]], [8, ["GO", "Sql"]]]);
    for (const limit of [1, 2, 4]) {
        const seen = [];
        for (let page = 1; page <= Math.ceil(9 / limit); page++) {
            seen.push(...await order(`?limit=${limit}&page=${page}`));
        }
        assert.deepEqual(seen, expected, "limit=" + limit);
    }
    assert.deepEqual(await order("?page=4&limit=3"), []);
});

test("skills are whole names, ignoring case and spaces, and count once", async () => {
    const { find } = await setup(["React", "  node.JS ", "react", "REACT ", "", "  ", "Élan"], [
        // one skill in common, however often it is listed
        ["react", "React", " REACT  "],
        ["React Native", "Reac", "Node", "NodeXjs"],
        [" Node.js\t", "ÉLAN"],
        ["", " "]
    ]);
    assert.deepEqual(await find(), [
        [2, [" Node.js\t", "ÉLAN"]], [0, ["react"]], [1, []], [3, []]
    ]);
});

test("special characters are plain text", async () => {
    const special = ["C++", "C#", ".NET", "$name", "$$ROOT", ".*", "(a+)+$", "a|b", "^x", "[y]", "\\d"];
    const { find } = await setup(special, [
        ["C", "xNET", "name", "ab", "a", "x", "y", "1"],
        ["c++"],
        special,
        ["$NAME", ".net", "c#"]
    ]);
    assert.deepEqual(await find(), [
        [2, special], [3, ["$NAME", ".net", "c#"]], [1, ["c++"]], [0, []]
    ]);
});

test("without skills of your own the order is by _id and nothing is shared", async () => {
    for (const mine of [undefined, null, []]) {
        await User.deleteMany({});
        const { find } = await setup(mine, [["Go"], undefined, null, ["Go", "React"]]);
        assert.deepEqual(await find(), [[0, []], [1, []], [2, []], [3, []]], JSON.stringify(mine));
    }
});

test("the order holds with filters and search, and hidden users stay hidden", async () => {
    const skills = ["Go", "React"];
    const { me, users, find, order, get } = await setup(skills, [
        ["Go"], skills, [], skills,
        // hidden below, all of them the best matches
        skills, skills, skills, skills, skills, skills, skills
    ]);
    const [ignored, connected, blocked, blocker, suspended, underage, unverified] = users.slice(4);
    await me.agent.post("/request/send/ignored/" + ignored.id).expect(200);
    await connect(me, connected);
    await me.agent.post("/blocks").send({ userId: blocked.id }).expect(200);
    await blocker.agent.post("/blocks").send({ userId: me.id }).expect(200);
    await store(suspended, { suspendedAt: new Date() });
    await store(underage, { age: 17 });
    await store(unverified, { emailVerified: false });

    assert.deepEqual(await order(), [1, 3, 0, 2]);
    assert.deepEqual(await order("?q=user&minAge=18&maxAge=30"), [1, 3, 0, 2]);
    // a filter names what is wanted, the order still follows all of my skills
    assert.deepEqual(await find("?skills=go&q=user"), [[1, skills], [3, skills], [0, ["Go"]]]);
    assert.deepEqual(await order("?skills=go&q=user&limit=2&page=2"), [0]);

    await store(users[2], { gender: "female" });
    await store(users[0], { gender: "female" });
    assert.deepEqual(await order("?gender=female"), [0, 2]);

    const [first] = await get("?limit=1");
    assert.deepEqual(Object.keys(first).sort(),
        ["_id", "about", "age", "firstName", "lastName", "sharedSkills", "skills", "sprintRecord", "username"]);
});

test("someone deleted while the feed is read is left out", async (t) => {
    const { users, order } = await setup(["Go"], [["Go"], ["Go"], []]);
    const aggregate = User.aggregate;
    t.mock.method(User, "aggregate", async (pipeline) => {
        const rows = await aggregate.call(User, pipeline);
        await User.deleteOne({ _id: users[0].id });
        return rows;
    });
    assert.deepEqual(await order(), [1, 2]);
});

test("an absurdly long skill doesn't break the feed", async () => {
    const long = "+".repeat(40000);
    const { find } = await setup([long, "Go"], [[long], ["Go"]]);
    assert.deepEqual(await find(), [[1, ["Go"]], [0, []]]);
});
