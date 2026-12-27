const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { OAuth2Client } = require("google-auth-library");
const { app, request, PASSWORD, useDatabase, uniqueUsername, createUser, connect } = require("./helpers");
const User = require("../src/models/user");
const ConnectionRequest = require("../src/models/connectionRequest");
const Message = require("../src/models/message");
const Project = require("../src/models/project");
const Sprint = require("../src/models/sprint");

useDatabase();

const UNDER = "You must be 18 or older to use DevMeet";
const INVALID = "Enter your age as a whole number up to 100";
const REFUSALS = {
    AGE_REQUIRED: { message: "Add your age to continue", code: "AGE_REQUIRED" },
    UNDER_AGE: { message: UNDER, code: "UNDER_AGE" }
};
// undefined: not sent at all
const REFUSED_AGES = [
    [17, UNDER], [0, UNDER], [-5, UNDER], [101, INVALID], [17.5, INVALID], [18.5, INVALID],
    ["25", INVALID], ["17", INVALID], ["", INVALID], [null, INVALID], [true, INVALID], [[25], INVALID], [{ $gt: 1 }, INVALID]
];

// as stored by older versions of the app. undefined removes the age
const setAge = ({ id }, age) => User.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(id) },
    age === undefined ? { $unset: { age: 1 } } : { $set: { age } }
);
const storedAge = async ({ id }) => (await User.findById(id).lean()).age;
const ids = (list) => list.map((item) => item._id);

const signup = (age) => request(app).post("/signup").send({
    firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId: "al@example.com", password: PASSWORD, age
});

test("signup requires a whole number from 18 to 100, and stores nothing otherwise", async () => {
    for (const [age, message] of [...REFUSED_AGES, [undefined, INVALID]]) {
        const res = await signup(age).expect(400);
        assert.equal(res.text, "ERROR : " + message, JSON.stringify(age));
        assert.equal(await User.countDocuments(), 0);
    }
    for (const age of [18, 100]) {
        await signup(age).expect(200);
        assert.equal((await User.findOne().lean()).age, age);
        await User.deleteMany({});
    }
});

test("profile edit follows the same rules, and the age can't be removed", async () => {
    const al = await createUser("Al");
    for (const [age, message] of REFUSED_AGES) {
        const res = await al.agent.patch("/profile/edit").send({ age, about: "Changed" }).expect(400);
        assert.equal(res.text, "Error : " + message, JSON.stringify(age));
    }
    const user = await User.findById(al.id).lean();
    assert.equal(user.age, 25);
    assert.notEqual(user.about, "Changed");
    for (const age of [18, 100]) {
        await al.agent.patch("/profile/edit").send({ age }).expect(200);
        assert.equal(await storedAge(al), age);
    }
});

test("a stored minor can't change the age, but can edit the rest", async () => {
    const kid = await createUser("Kid");
    await setAge(kid, 17);
    for (const age of [18, 30, 16, null, "30", 101]) {
        const res = await kid.agent.patch("/profile/edit").send({ age, about: "Changed" }).expect(403);
        assert.deepEqual(res.body, REFUSALS.UNDER_AGE, JSON.stringify(age));
    }
    assert.equal(await storedAge(kid), 17);
    assert.notEqual((await User.findById(kid.id).lean()).about, "Changed");

    await kid.agent.patch("/profile/edit").send({ about: "Hi" }).expect(200);
    // a whole form, with the age as it is
    await kid.agent.patch("/profile/edit").send({ about: "Hello", age: 17 }).expect(200);
    assert.equal(await storedAge(kid), 17);
});

test("an existing account without an age saves other fields, adds its age and gets in", async () => {
    const al = await createUser("Al");
    await setAge(al, undefined);
    await al.agent.get("/feed").expect(403);
    await al.agent.patch("/profile/edit").send({ about: "Hi" }).expect(200);
    for (const [age, message] of [[17, UNDER], [null, INVALID]]) {
        const res = await al.agent.patch("/profile/edit").send({ age }).expect(400);
        assert.equal(res.text, "Error : " + message);
    }
    assert.equal(await storedAge(al), undefined);
    await al.agent.patch("/profile/edit").send({ age: 18 }).expect(200);
    await al.agent.get("/feed").expect(200);
});

const PUBLIC = [
    "get /", "post /signup", "post /login", "post /logout", "get /username/available", "get /verify-email",
    "post /verify-email", "post /verify-email/resend", "post /auth/google",
    "post /password/forgot", "post /password/reset", "get /photos/:userId"
];
const ANY_AGE = ["get /profile/view", "patch /profile/edit", "patch /profile/password"];

// every route of the app, so that a new one is checked without being listed here
const getRoutes = () => app.router.stack
    .flatMap((layer) => layer.route ? [layer] : layer.handle.stack || [])
    .flatMap(({ route }) => route
        ? Object.keys(route.methods).map((method) => ({ method, path: route.path }))
        : []);

test("every other route is closed without an adult age", async () => {
    const al = await createUser("Al");
    const closed = getRoutes().filter(({ method, path }) => ![...PUBLIC, ...ANY_AGE].includes(method + " " + path));
    const groups = new Set(closed.map(({ path }) => path.split("/")[1]));
    for (const group of ["request", "user", "feed", "chat", "projects", "sprints", "notifications"]) {
        assert.ok(groups.has(group), group);
    }

    for (const [age, code] of [[undefined, "AGE_REQUIRED"], [null, "AGE_REQUIRED"], [17, "UNDER_AGE"], [0, "UNDER_AGE"]]) {
        await setAge(al, age);
        for (const { method, path } of closed) {
            const res = await al.agent[method](path.replace(/:\w+/g, al.id));
            assert.equal(res.status, 403, `${method} ${path} with ${age}`);
            assert.deepEqual(res.body, REFUSALS[code]);
        }
        const view = await al.agent.get("/profile/view").expect(200);
        assert.equal(view.body.age, age);
        await al.agent.patch("/profile/edit").send({ about: "Hi" }).expect(200);
        // past the age check, to the password's own
        const password = await al.agent.patch("/profile/password").send({}).expect(400);
        assert.equal(password.body.code, "WEAK_PASSWORD");
        await request(app).post("/logout").expect(200);
    }
    await setAge(al, 18);
    await al.agent.get("/feed").expect(200);
});

test("the feeds and new requests leave out everyone without an adult age", async () => {
    const [me, adult, none, kid] = [
        await createUser("Me"), await createUser("Adult"), await createUser("None"), await createUser("Kid")
    ];
    const [friend, lost, child] = [await createUser("Friend"), await createUser("Lost"), await createUser("Child")];
    for (const other of [friend, lost, child]) {
        await connect(me, other);
    }
    for (const owner of [adult, none, kid, friend, lost, child]) {
        await Project.create({ ownerId: owner.id, title: "T", description: "D" });
    }
    await User.updateMany({ _id: { $in: [adult.id, none.id, kid.id] } }, { isPublic: true });
    await setAge(adult, 18);
    await setAge(none, undefined);
    await setAge(lost, undefined);
    await setAge(kid, 17);
    await setAge(child, 17);

    assert.deepEqual(ids((await me.agent.get("/feed").expect(200)).body.data), [adult.id]);
    const projects = (await me.agent.get("/feed/projects").expect(200)).body.data;
    assert.deepEqual(projects.map((project) => project.owner._id), [friend.id, adult.id]);

    const missing = await me.agent.post("/request/send/interested/" + new mongoose.Types.ObjectId()).expect(404);
    for (const other of [none, kid]) {
        for (const status of ["interested", "ignored"]) {
            const res = await me.agent.post(`/request/send/${status}/${other.id}`).expect(404);
            assert.deepEqual(res.body, missing.body);
        }
    }
    await me.agent.post("/request/send/interested/" + adult.id).expect(200);
    assert.equal(await ConnectionRequest.countDocuments(), 4);
});

const invite = (from, to) => from.agent.post("/sprints").send({
    userId: to.id, goal: "Goal", durationDays: 3,
    tasks: [{ text: "one", assignee: "me" }, { text: "two", assignee: "partner" }]
});

const sprintFrom = (inviter, invitee, extra) => Sprint.create({
    inviterId: inviter.id, inviteeId: invitee.id, pairKey: Sprint.getPairKey(inviter.id, invitee.id),
    goal: "Goal", durationDays: 3,
    tasks: [{ ownerId: inviter.id, text: "one" }, { ownerId: invitee.id, text: "two" }], ...extra
});

test("minors are left out of lists and totals, while connections without an age stay", async () => {
    const me = await createUser("Me");
    const [lost, child] = [await createUser("Lost"), await createUser("Child")];
    const [asker, kid] = [await createUser("Asker"), await createUser("Kid")];
    for (const other of [lost, child]) {
        await connect(me, other);
        await other.agent.post("/chat/" + me.id).send({ text: "hi" }).expect(201);
    }
    for (const other of [asker, kid]) {
        await other.agent.post("/request/send/interested/" + me.id).expect(200);
    }
    // an invitation and an answer from each kind
    for (const other of [lost, child]) {
        await sprintFrom(other, me);
    }
    for (const other of [asker, kid]) {
        await sprintFrom(me, other, { status: "declined", unseenAnswerAt: new Date() });
    }
    await setAge(lost, undefined);
    await setAge(asker, undefined);
    await setAge(child, 17);
    await setAge(kid, 17);

    const get = async (path) => (await me.agent.get(path).expect(200)).body;
    assert.deepEqual(ids((await get("/user/connection")).data), [lost.id]);
    assert.deepEqual((await get("/user/requests/received")).data.map((row) => row.fromUserId._id), [asker.id]);
    const unread = await get("/chat/unread");
    assert.deepEqual(unread, { data: [{ userId: lost.id, count: 1 }], total: 1 });
    const notifications = await get("/notifications");
    assert.equal(notifications.total, 4);
    assert.deepEqual(
        notifications.data.map((n) => n.type + " " + n.user._id).sort(),
        [
            "connectionRequest " + asker.id, "message " + lost.id,
            "sprintDeclined " + asker.id, "sprintInvitation " + lost.id
        ]
    );

    // nothing was deleted
    assert.equal(await ConnectionRequest.countDocuments(), 4);
    assert.equal(await Message.countDocuments(), 2);
    assert.equal(await Sprint.countDocuments(), 4);
});

test("chat and sprint invitations are refused for minors only", async () => {
    const [me, lost, child, stranger] = [
        await createUser("Me"), await createUser("Lost"), await createUser("Child"), await createUser("Stranger")
    ];
    await connect(me, lost);
    await connect(me, child);
    await setAge(lost, undefined);
    await setAge(child, 17);
    const upTo = String(new mongoose.Types.ObjectId());
    const chats = (other) => [
        me.agent.get("/chat/" + other.id),
        me.agent.post("/chat/" + other.id).send({ text: "hi" }),
        me.agent.post(`/chat/${other.id}/read`).send({ upTo })
    ];

    const refused = await Promise.all(chats(stranger));
    const minor = await Promise.all(chats(child));
    for (const [i, res] of minor.entries()) {
        assert.equal(res.status, 403);
        assert.deepEqual(res.body, refused[i].body);
    }
    assert.deepEqual((await Promise.all(chats(lost))).map((res) => res.status), [200, 201, 200]);
    assert.equal(await Message.countDocuments(), 1);

    const notConnected = await invite(me, stranger).expect(403);
    assert.deepEqual((await invite(me, child).expect(403)).body, notConnected.body);
    await invite(me, lost).expect(201);
});

test("requests and sprints that already exist with a minor are hidden and can't be used", async () => {
    const [me, lost, child] = [await createUser("Me"), await createUser("Lost"), await createUser("Child")];
    for (const other of [lost, child]) {
        await other.agent.post("/request/send/interested/" + me.id).expect(200);
    }
    const fromLost = await sprintFrom(lost, me);
    const fromChild = await sprintFrom(child, me);
    await setAge(lost, undefined);
    await setAge(child, 17);

    assert.deepEqual(ids((await me.agent.get("/sprints").expect(200)).body.data), [fromLost.id]);
    await me.agent.get("/sprints/" + fromLost.id).expect(200);
    await me.agent.get("/sprints/" + fromChild.id).expect(404);
    await me.agent.post(`/sprints/${fromChild.id}/accept`).expect(404);
    await me.agent.post(`/sprints/${fromChild.id}/decline`).expect(404);
    assert.equal((await Sprint.findById(fromChild.id)).status, "invited");
    await me.agent.post(`/sprints/${fromLost.id}/accept`).expect(200);

    const requestFrom = (other) => ConnectionRequest.findOne({ fromUserId: other.id });
    for (const status of ["accepted", "rejected"]) {
        await me.agent.post(`/request/review/${status}/${(await requestFrom(child)).id}`).expect(404);
    }
    assert.equal((await requestFrom(child)).status, "interested");
    await me.agent.post(`/request/review/accepted/${(await requestFrom(lost)).id}`).expect(200);
});

test("a new Google user has no age until they add it", async (t) => {
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
        getPayload: () => ({ sub: "g-1", email: "al@gmail.com", email_verified: true, given_name: "Al" })
    }));
    const agent = request.agent(app);
    const res = await agent.post("/auth/google").send({ credential: "token" }).expect(200);
    assert.equal("age" in res.body, false);
    assert.deepEqual((await agent.get("/feed").expect(403)).body, REFUSALS.AGE_REQUIRED);
    await agent.patch("/profile/edit").send({ age: 30 }).expect(200);
    await agent.get("/feed").expect(200);
});
