const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const bcrypt = require("bcrypt");
const { OAuth2Client } = require("google-auth-library");
const { app, request, PASSWORD, useDatabase, createUser, verifyUser, connect } = require("./helpers");
const User = require("../src/models/user");
const { usernameStore, signupStore, googleStore } = require("../src/middlewares/rateLimit");

useDatabase();

const RULE = "Username must be 3-20 characters: letters, numbers or _, starting with a letter";
const TAKEN = "This username is already taken";
const INVALID = [undefined, null, 5, true, ["abc"], { $ne: null }, "", "   ", "ab", "1abc", "_abc", "a".repeat(21), "a-bc", "a bc", "ab.c", "\u00e9mile"];
const RESERVED = ["admin", "Root", " SUPPORT ", "devmeet", "api", "null", "undefined", "me"];

test.beforeEach(async (t) => {
    await Promise.all([usernameStore.resetAll(), signupStore.resetAll(), googleStore.resetAll()]);
    // by default the "token" is the claims as JSON
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async ({ idToken }) => ({
        getPayload: () => JSON.parse(idToken)
    }));
});

const signup = (username, emailId = "al@example.com") => request(app).post("/signup")
    .send({ firstName: "Al", lastName: "Test", username, emailId, password: PASSWORD, age: 25 });
const available = async (query) => (await request(app).get("/username/available" + query).expect(200)).body;
const google = (extra) => request(app).post("/auth/google").send({
    credential: JSON.stringify({
        sub: "g-1", email: "secretbox@gmail.com", email_verified: true,
        given_name: "Al", family_name: "Smith", ...extra
    })
});
const usernameOf = async (emailId) => (await User.findOne({ emailId }).lean()).username;
// as saved before usernames existed
const insertLegacy = async (emailId, extra) => (await User.collection.insertOne({
    firstName: "Old", emailId, password: await bcrypt.hash(PASSWORD, 4), age: 25, ...extra
})).insertedId;

test("signup stores the username trimmed and lowercased", async () => {
    await signup("  Al_Dev9 ").expect(200);
    await verifyUser("al@example.com");
    const res = await request(app).post("/login").send({ emailId: "al@example.com", password: PASSWORD }).expect(200);
    assert.equal(res.body.username, "al_dev9");

    await signup("abc", "b@example.com").expect(200);
    await signup("a".repeat(20), "c@example.com").expect(200);
});

test("signup rejects invalid and reserved usernames", async () => {
    for (const [values, message] of [[INVALID, RULE], [RESERVED, TAKEN]]) {
        for (const value of values) {
            const res = await signup(value).expect(400);
            assert.equal(res.text, "ERROR : " + message, JSON.stringify(value));
        }
    }
    assert.equal(await User.countDocuments(), 0);
});

test("a username is taken whatever the case", async () => {
    await signup("Sam").expect(200);
    const res = await signup("sAM", "bo@example.com").expect(400);
    assert.equal(res.text, "ERROR : " + TAKEN);
    assert.equal(await User.countDocuments(), 1);
});

for (const [name, raceTheIndex] of [["", false], [" when all pass the check", true]]) {
    test(`concurrent signups for one username create one account${name}`, async (t) => {
        if (raceTheIndex) {
            t.mock.method(User, "exists", async () => null);
        }
        const results = await Promise.all(Array.from({ length: 6 }, (_, n) =>
            signup(n % 2 ? "Sam" : "sam", `al${n}@example.com`)));
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 400, 400, 400, 400, 400]);
        for (const res of results.filter((r) => r.status === 400)) {
            assert.equal(res.text, "ERROR : " + TAKEN);
        }
        assert.equal(await User.countDocuments(), 1);
    });
}

test("an expired signup can register again with its username, and survives a taken one", async () => {
    await signup("sam").expect(200);
    await signup("other", "bo@example.com").expect(200);
    await User.updateOne({ emailId: "al@example.com" }, { verifyTokenExpires: new Date(Date.now() - 1000) });

    assert.equal((await signup("other").expect(400)).text, "ERROR : " + TAKEN);
    assert.equal(await usernameOf("al@example.com"), "sam");

    await signup("sam").expect(200);
    assert.equal(await User.countDocuments(), 2);
});

test("the username index is unique and only covers strings", async () => {
    const index = (await User.collection.indexes()).find((i) => i.name === "username_1");
    assert.equal(index.unique, true);
    assert.deepEqual(index.partialFilterExpression, { username: { $type: "string" } });
});

test("accounts without a username keep working and saving", async () => {
    const me = await createUser("Me");
    const first = String(await insertLegacy("old@example.com"));
    await insertLegacy("older@example.com");

    const agent = request.agent(app);
    await agent.post("/login").send({ emailId: "old@example.com", password: PASSWORD }).expect(200);
    await agent.patch("/profile/edit").send({ about: "Still here" }).expect(200);
    await agent.patch("/profile/password").send({ currentPassword: PASSWORD, newPassword: "N3w!Password" }).expect(200);
    await connect(me, { agent, id: first });
    assert.equal((await me.agent.get("/user/connection").expect(200)).body.data.length, 1);
    assert.equal((await me.agent.get("/feed").expect(200)).body.data.length, 1);
    assert.equal(await usernameOf("old@example.com"), undefined);
});

test("profile edit sets and changes a username, but never clears it", async () => {
    await createUser("Bo");
    await insertLegacy("old@example.com");
    const agent = request.agent(app);
    await agent.post("/login").send({ emailId: "old@example.com", password: PASSWORD }).expect(200);
    const edit = (username) => agent.patch("/profile/edit").send({ username });

    assert.equal((await edit(" Old_One ").expect(200)).body.info.username, "old_one");
    await edit("OLD_ONE").expect(200);
    assert.equal((await edit("newer").expect(200)).body.info.username, "newer");

    for (const value of INVALID.filter((v) => v !== undefined)) {
        const res = await edit(value).expect(400);
        assert.equal(res.text, "Error : " + RULE, JSON.stringify(value));
    }
    for (const value of [...RESERVED, "BO_USER"]) {
        const res = await edit(value).expect(400);
        assert.equal(res.text, "Error : " + TAKEN, value);
    }
    assert.equal(await usernameOf("old@example.com"), "newer");
});

test("two users changing to one username at once: one gets it", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    const results = await Promise.all([al, bo].map((user) =>
        user.agent.patch("/profile/edit").send({ username: "wanted" })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    assert.equal(results.find((r) => r.status === 400).text, "Error : " + TAKEN);
    assert.equal(await User.countDocuments({ username: "wanted" }), 1);
});

test("feed, requests and connections include the username", async () => {
    const [al, bo, cy] = [await createUser("Al"), await createUser("Bo"), await createUser("Cy")];
    await connect(al, bo);
    await cy.agent.post("/request/send/interested/" + bo.id).expect(200);

    assert.equal((await al.agent.get("/feed").expect(200)).body.data[0].username, "cy_user");
    assert.equal((await bo.agent.get("/user/requests/received").expect(200)).body.data[0].fromUserId.username, "cy_user");
    assert.equal((await al.agent.get("/user/connection").expect(200)).body.data[0].username, "bo_user");
});

test("availability is public and matches the signup rules", async () => {
    await signup("sam").expect(200);
    assert.deepEqual(await available("?username=%20Free_1%20"), { available: true, message: "This username is available" });
    for (const value of ["sam", "SAM", "admin", "me"]) {
        assert.deepEqual(await available("?username=" + value), { available: false, message: TAKEN }, value);
    }
    for (const query of ["", "?username=", "?username=ab", "?username=1abc", "?username=a&username=bcd", "?username[$ne]=x"]) {
        assert.deepEqual(await available(query), { available: false, message: RULE }, query);
    }
});

test("availability is limited to 60 a minute per IP, apart from signup", async () => {
    for (let n = 0; n < 60; n++) {
        await available("?username=sam");
    }
    const res = await request(app).get("/username/available?username=sam").expect(429);
    assert.match(res.text, /Too many requests/);
    assert.match(res.headers["ratelimit-policy"], /w=60/);
    await signup("sam").expect(200);
});

test("a new Google user gets a username from the name, never from the email address", async () => {
    const cases = [
        [{}, /^alsmith\d{6}$/],
        [{ given_name: "Jos\u00e9", family_name: "O'Neil-Longlastname" }, /^joseoneillongl\d{6}$/],
        [{ given_name: "42", family_name: undefined }, /^dev\d{6}$/],
        [{ given_name: "\u0906\u0936\u093e", family_name: undefined }, /^dev\d{6}$/],
        [{ given_name: undefined, family_name: undefined, name: "Full Name" }, /^fullname\d{6}$/],
        [{ given_name: undefined, family_name: undefined }, /^dev\d{6}$/],
        [{ given_name: undefined, family_name: undefined, name: "secretbox@gmail.com" }, /^dev\d{6}$/]
    ];
    for (const [extra, pattern] of cases) {
        await User.deleteMany({});
        const res = await google(extra).expect(200);
        assert.match(res.body.username, pattern);
    }
});

// the random digits, in this order; the last one repeats
const fixDigits = (t, ...digits) => t.mock.method(crypto, "randomInt", () => digits.length > 1 ? digits.shift() : digits[0]);

for (const [name, extra] of [["new", null], ["linked", { emailVerified: true }], ["taken over", { emailVerified: false }]]) {
    test(`a username clash is retried for a ${name} Google user`, async (t) => {
        await insertLegacy("holder@example.com", { username: "alsmith111111" });
        if (extra) {
            await insertLegacy("secretbox@gmail.com", extra);
        }
        const digits = fixDigits(t, 111111, 222222);
        const res = await google().expect(200);
        assert.equal(res.body.username, "alsmith222222");
        assert.equal(digits.mock.callCount(), 2);
        assert.equal(await User.countDocuments(), 2);
    });
}

test("running out of usernames is a server error, not an account conflict", async (t) => {
    t.mock.method(console, "error", () => {});
    await insertLegacy("holder@example.com", { username: "alsmith111111" });
    fixDigits(t, 111111);
    await google().expect(500);
    assert.equal(await User.countDocuments(), 1);
});

for (const [name, extra] of [["linked", { emailVerified: true }], ["taken over", { emailVerified: false }]]) {
    test(`a ${name} account keeps its username`, async () => {
        await insertLegacy("secretbox@gmail.com", { username: "chosen", ...extra });
        assert.equal((await google().expect(200)).body.username, "chosen");
    });
}

test("concurrent first Google logins to an account without a username all succeed", async () => {
    await insertLegacy("secretbox@gmail.com");
    const results = await Promise.all(Array.from({ length: 6 }, () => google()));
    assert.deepEqual(results.map((r) => r.status), Array(6).fill(200));
    assert.equal(new Set(results.map((r) => r.body.username)).size, 1);
});
