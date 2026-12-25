const test = require("node:test");
const assert = require("node:assert/strict");
const { app, request, PASSWORD, useDatabase, createUser, connect } = require("./helpers");
const User = require("../src/models/user");

useDatabase();

const ids = (list) => list.map((user) => user._id);

test("password change validates and then replaces the password", async () => {
    const al = await createUser("Al");
    const bodies = [
        {}, { newPassword: "weak", currentPassword: PASSWORD }, { newPassword: 12345678, currentPassword: PASSWORD },
        // the old body
        { password: "N3w!Password" }, undefined
    ];
    for (const body of bodies) {
        await al.agent.patch("/profile/password").send(body).expect(400);
    }

    const res = await al.agent.patch("/profile/password")
        .send({ currentPassword: PASSWORD, newPassword: "N3w!Password" }).expect(200);
    assert.equal(res.body.message, "Password changed");

    const login = (password) => request(app).post("/login").send({ emailId: al.emailId, password });
    await login(PASSWORD).expect(404);
    await login("N3w!Password").expect(200);
});

test("profile edit accepts allowed fields only", async () => {
    const al = await createUser("Al");
    const changes = {
        firstName: "Bo", lastName: "B", about: "Hi", gender: "others",
        age: 30, skills: ["node"], photoUrl: "http://example.com/a.png"
    };
    const res = await al.agent.patch("/profile/edit").send(changes).expect(200);
    for (const [key, value] of Object.entries(changes)) {
        assert.deepEqual(res.body.info[key], value);
    }
    assert.equal("password" in res.body.info, false);

    const view = await al.agent.get("/profile/view").expect(200);
    assert.equal("password" in view.body, false);

    await al.agent.patch("/profile/edit").send({ emailId: "x@example.com" }).expect(400);
    await al.agent.patch("/profile/edit").send({ gender: "nope" }).expect(400);
    const empty = await al.agent.patch("/profile/edit").expect(400);
    assert.equal(empty.text, "Error : Invalid edit requests");
});

test("an existing user with a long-standing short name can still save", async () => {
    const al = await createUser("A");
    await al.agent.patch("/profile/edit").send({ about: "Hi" }).expect(200);
});

test("send and review a request, after which both sides see the match", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    await User.updateOne({ _id: al.id }, { photoUrl: "http://example.com/al.png" });

    await al.agent.post("/request/send/interested/" + al.id).expect(400);
    const sent = await al.agent.post("/request/send/interested/" + bo.id).expect(200);
    await bo.agent.post("/request/send/interested/" + al.id).expect(400);

    const received = await bo.agent.get("/user/requests/received").expect(200);
    assert.equal(received.body.data[0].fromUserId.photoUrl, "http://example.com/al.png");

    await al.agent.post("/request/review/accepted/" + sent.body.data._id).expect(404);
    await bo.agent.post("/request/review/accepted/not-an-id").expect(400);
    const review = await bo.agent.post("/request/review/accepted/" + sent.body.data._id).expect(200);
    assert.equal(review.body.message, "Connection request accepted");

    const alMatches = await al.agent.get("/user/connection").expect(200);
    const boMatches = await bo.agent.get("/user/connection").expect(200);
    assert.deepEqual(ids(alMatches.body.data), [bo.id]);
    assert.deepEqual(ids(boMatches.body.data), [al.id]);
    assert.equal("password" in alMatches.body.data[0], false);
});

test("deleted users are left out of requests and matches", async () => {
    const [al, bo, cy] = [await createUser("Al"), await createUser("Bo"), await createUser("Cy")];
    await connect(al, bo);
    await cy.agent.post("/request/send/interested/" + bo.id).expect(200);
    await User.deleteMany({ _id: { $in: [al.id, cy.id] } });

    assert.deepEqual((await bo.agent.get("/user/connection").expect(200)).body.data, []);
    assert.deepEqual((await bo.agent.get("/user/requests/received").expect(200)).body.data, []);
});

test("feed excludes yourself and anyone with a request, and pages stably", async () => {
    const me = await createUser("Me");
    const others = [];
    for (const name of ["Al", "Bo", "Cy", "Di"]) {
        others.push(await createUser(name));
    }
    const [al, bo, cy, di] = others;
    await me.agent.post("/request/send/ignored/" + al.id).expect(200);
    await bo.agent.post("/request/send/interested/" + me.id).expect(200);

    const feed = async (query) => (await me.agent.get("/feed" + query).expect(200)).body.data;
    const all = await feed("");
    assert.deepEqual(ids(all), [cy.id, di.id]);
    assert.equal("password" in all[0], false);
    assert.equal("emailId" in all[0], false);

    assert.deepEqual(ids(await feed("?page=2&limit=1")), [di.id]);
    assert.deepEqual(ids(await feed("?page=-3&limit=-5")), [cy.id]);
});

test("feed, requests and connections expose profile fields but no credentials", async () => {
    const [al, bo, cy] = [await createUser("Al"), await createUser("Bo"), await createUser("Cy")];
    const profile = { age: 28, gender: "female", about: "Hi there" };
    for (const user of [al, bo, cy]) {
        await user.agent.patch("/profile/edit").send(profile).expect(200);
    }
    const check = (user) => {
        for (const [key, value] of Object.entries(profile)) {
            assert.equal(user[key], value);
        }
        assert.equal("password" in user, false);
        assert.equal("emailId" in user, false);
    };

    await connect(al, bo);
    await cy.agent.post("/request/send/interested/" + bo.id).expect(200);

    check((await al.agent.get("/feed").expect(200)).body.data[0]);
    check((await bo.agent.get("/user/requests/received").expect(200)).body.data[0].fromUserId);
    check((await al.agent.get("/user/connection").expect(200)).body.data[0]);
    check((await bo.agent.get("/user/connection").expect(200)).body.data[0]);
});
