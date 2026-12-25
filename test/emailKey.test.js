const test = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcrypt");
const { app, request, PASSWORD, useDatabase, uniqueUsername, verifyUser } = require("./helpers");
const User = require("../src/models/user");
const { getEmailKey } = require("../src/utils/emailKey");

useDatabase();

const signup = (emailId) => request(app).post("/signup")
    .send({ firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId, password: PASSWORD, age: 25 });
const login = (emailId) => request(app).post("/login").send({ emailId, password: PASSWORD });

const assertTaken = async (emailId) => {
    const res = await signup(emailId).expect(400);
    assert.equal(res.text, "ERROR : An account with this emailId already exists");
};

// as saved before emailKey existed, bypassing the model
const insertLegacy = async (...emails) => {
    const password = await bcrypt.hash(PASSWORD, 4);
    await User.collection.insertMany(emails.map((emailId) => ({ firstName: "Old", emailId, password })));
};

test("the key ignores dots, tags and googlemail.com only for Gmail", () => {
    assert.equal(getEmailKey("  J.Doe+x+y@GoogleMail.com "), "jdoe@gmail.com");
    assert.equal(getEmailKey("J.Doe+x@Example.com"), "j.doe+x@example.com");
    // nothing left of the name, so the address is kept rather than shared
    assert.equal(getEmailKey("+a@gmail.com"), "+a@gmail.com");
});

const ALIASES = [
    "jdoe@gmail.com", "j.doe@gmail.com", "j.d.o.e@gmail.com", "jdoe+work@gmail.com",
    "J.Doe+a.b@GMAIL.com", "jdoe@googlemail.com", "j.doe+x@googlemail.com"
];

for (const first of ["jdoe@gmail.com", "J.Do.e+first@googlemail.com"]) {
    test(`after ${first} registers, every alias is rejected`, async () => {
        await signup(first).expect(200);
        for (const alias of ALIASES) {
            await assertTaken(alias);
        }
        assert.equal(await User.countDocuments(), 1);
    });
}

test("different Gmail users are accepted, including prefixes of each other", async () => {
    for (const emailId of ["john.smith@gmail.com", "john@gmail.com", "johnsmith1@gmail.com", "smith@gmail.com"]) {
        await signup(emailId).expect(200);
    }
});

test("dots and tags are significant outside Gmail", async () => {
    for (const emailId of ["jdoe@example.com", "j.doe@example.com", "jdoe+x@example.com", "jdoe@gmail.com"]) {
        await signup(emailId).expect(200);
    }
    await assertTaken("JDoe@Example.com");
});

test("a legacy user without emailKey blocks its aliases", async () => {
    await insertLegacy("j.doe+old@googlemail.com", "a+b@gmail.com", "x.y@example.com");
    for (const alias of ["jdoe@gmail.com", "J.D.oe+new@gmail.com", "j.doe+old@googlemail.com", "a@gmail.com", "X.Y@example.com"]) {
        await assertTaken(alias);
    }
    assert.equal(await User.countDocuments(), 3);
    await signup("jdo@gmail.com").expect(200);
    await signup("xy@example.com").expect(200);
});

test("characters with a meaning in regular expressions are matched literally", async () => {
    await insertLegacy("abbb@gmail.com", "cd@gmail.com");
    await signup("ab*@gmail.com").expect(200);
    await signup("c|d@gmail.com").expect(200);
});

test("concurrent signups with two aliases create one user", async (t) => {
    // make both requests pass the duplicate check, so the unique index decides
    t.mock.method(User, "exists", async () => null);
    const results = await Promise.all([signup("j.doe@gmail.com"), signup("jdoe+x@googlemail.com")]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    assert.match(results.find((r) => r.status === 400).text, /already exists/);
    assert.equal(await User.countDocuments(), 1);
});

test("emailKey is not in responses, and login uses the registered address", async () => {
    await signup("J.Doe+x@googlemail.com").expect(200);
    assert.equal((await User.findOne()).emailKey, "jdoe@gmail.com");
    await verifyUser("j.doe+x@googlemail.com");

    const agent = request.agent(app);
    const res = await agent.post("/login").send({ emailId: "j.doe+x@googlemail.com", password: PASSWORD }).expect(200);
    assert.equal(res.body.emailId, "j.doe+x@googlemail.com");
    const view = await agent.get("/profile/view").expect(200);
    const edit = await agent.patch("/profile/edit").send({ about: "hi" }).expect(200);
    for (const body of [res.body, view.body, edit.body.info]) {
        assert.equal("emailKey" in body, false);
    }
    await login("jdoe@gmail.com").expect(404);
});

// existing: indexes a database may already have before the app starts
for (const [name, existing] of [["no emailId index", null], ["the old unique emailId index", { emailId: 1 }]]) {
    test(`indexes build on a database with ${name}`, async (t) => {
        await User.collection.dropIndexes();
        t.after(async () => {
            await User.deleteMany({});
            await User.collection.dropIndexes();
            await User.createIndexes();
        });
        if (existing) {
            await User.collection.createIndex(existing, { unique: true });
        } else {
            await insertLegacy("twin@gmail.com", "twin@gmail.com");
        }

        await User.createIndexes();
        const indexes = await User.collection.indexes();
        assert.equal(indexes.find((i) => i.name === "emailKey_1").unique, true);
        assert.ok(indexes.some((i) => i.name === "emailId_1__id_1"));

        await signup("new@gmail.com").expect(200);
        await assert.rejects(
            User.create({ firstName: "Al", emailId: "n.ew@gmail.com", password: PASSWORD }),
            { code: 11000 }
        );
    });
}

test("accounts that already share an email can still be edited, and no more are added", async (t) => {
    await User.collection.dropIndexes();
    await insertLegacy("twin@gmail.com", "twin@gmail.com");
    await User.syncIndexes();
    assert.ok((await User.collection.indexes()).some((i) => i.name === "emailKey_1" && i.unique));

    const twins = await User.find({ emailId: "twin@gmail.com" });
    assert.equal(twins.length, 2);
    for (const twin of twins) {
        const token = await twin.getJWT();
        await request(app).patch("/profile/edit").set("Cookie", "token=" + token)
            .send({ about: "edited" }).expect(200);
    }
    assert.equal(await User.countDocuments({ about: "edited", emailKey: { $exists: false } }), 2);

    await login("twin@gmail.com").expect(200);
    await assertTaken("twin@gmail.com");
    await assertTaken("t.win+again@googlemail.com");
    assert.equal(await User.countDocuments(), 2);
});
