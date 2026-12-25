const test = require("node:test");
const assert = require("node:assert/strict");
const { app, request, useDatabase, createUser, connect } = require("./helpers");
const User = require("../src/models/user");
const ConnectionRequest = require("../src/models/connectionRequest");
const Message = require("../src/models/message");
const Sprint = require("../src/models/sprint");
const { sprintStore } = require("../src/middlewares/rateLimit");
const { seed } = require("../scripts/seed");

useDatabase();
test.beforeEach(() => sprintStore.resetAll());

const NONE = { data: [], total: 0 };
const unread = async (user) => (await user.agent.get("/chat/unread").expect(200)).body;
const notifications = async (user) => (await user.agent.get("/notifications").expect(200)).body;
const send = async (from, to, text = "hi") =>
    (await from.agent.post("/chat/" + to.id).send({ text }).expect(201)).body.data;
const read = (user, other, upTo) => user.agent.post(`/chat/${other.id}/read`).send({ upTo });
const countsOf = (body) => Object.fromEntries(body.data.map((row) => [row.userId, row.count]));
// al is connected to every other one
const people = async (...names) => {
    const users = [];
    for (const name of names) {
        users.push(await createUser(name));
    }
    for (const other of users.slice(1)) {
        await connect(users[0], other);
    }
    return users;
};

test("unread messages are counted per sender and in total", async () => {
    const [al, bo, cy] = await people("Al", "Bo", "Cy");
    assert.deepEqual(await unread(al), NONE);
    await send(bo, al);
    await send(bo, al);
    await send(cy, al);

    const body = await unread(al);
    assert.deepEqual(countsOf(body), { [bo.id]: 2, [cy.id]: 1 });
    assert.equal(body.total, 3);
    assert.deepEqual(await unread(bo), NONE);
    assert.deepEqual(await unread(cy), NONE);
});

test("reading up to a message leaves later ones and other chats unread, and can be repeated", async () => {
    const [al, bo, cy] = await people("Al", "Bo", "Cy");
    await send(bo, al);
    const second = await send(bo, al);
    const third = await send(bo, al);
    await send(cy, al);
    const before = await Message.find().sort({ _id: 1 }).lean();

    for (let i = 0; i < 2; i++) {
        const res = await read(al, bo, second._id).expect(200);
        assert.equal(typeof res.body.message, "string");
        assert.deepEqual(countsOf(await unread(al)), { [bo.id]: 1, [cy.id]: 1 });
    }
    const after = await Message.find().sort({ _id: 1 }).lean();
    assert.deepEqual(after.map((m) => "unread" in m), [false, false, true, true]);
    // the sender sees updatedAt, so reading must not change it
    assert.deepEqual(after.map((m) => m.updatedAt), before.map((m) => m.updatedAt));

    await read(al, bo, third._id).expect(200);
    assert.deepEqual(countsOf(await unread(al)), { [cy.id]: 1 });
});

test("only the receiver can mark a message as read", async () => {
    const [al, bo] = await people("Al", "Bo");
    const sent = await send(al, bo);
    await read(al, bo, sent._id).expect(200);
    await read(al, bo, "f".repeat(24)).expect(200);
    assert.deepEqual(countsOf(await unread(bo)), { [al.id]: 1 });
});

test("chat responses never reveal whether a message was read", async () => {
    const [al, bo] = await people("Al", "Bo");
    const sent = await send(al, bo);
    assert.equal("unread" in sent, false);
    assert.equal((await Message.findById(sent._id).lean()).unread, true);
    for (const [user, other] of [[al, bo], [bo, al]]) {
        const { data } = (await user.agent.get("/chat/" + other.id).expect(200)).body;
        assert.deepEqual(data, [sent]);
    }
    await read(bo, al, sent._id).expect(200);
    assert.deepEqual((await al.agent.get("/chat/" + bo.id).expect(200)).body.data, [sent]);
});

test("messages from before the feature count as read", async () => {
    const [al, bo] = await people("Al", "Bo");
    await Message.create({ fromUserId: bo.id, toUserId: al.id, text: "old" });
    assert.equal("unread" in (await Message.findOne().lean()), false);
    assert.deepEqual(await unread(al), NONE);
    assert.deepEqual(await notifications(al), NONE);
});

test("deleted senders and ones no longer connected are left out", async () => {
    const [al, bo, cy, di] = await people("Al", "Bo", "Cy", "Di");
    for (const sender of [bo, cy, di]) {
        await send(sender, al);
    }
    await User.deleteOne({ _id: bo.id });
    await ConnectionRequest.updateOne({ toUserId: cy.id }, { status: "rejected" });

    assert.deepEqual(await unread(al), { data: [{ userId: di.id, count: 1 }], total: 1 });
    const listed = await notifications(al);
    assert.deepEqual([listed.total, listed.data.map((n) => n._id)], [1, [di.id]]);
});

test("reading is validated, needs a login and a connection", async () => {
    const [al, bo] = await people("Al", "Bo");
    const cy = await createUser("Cy");
    const id = "a".repeat(24);

    await al.agent.post("/chat/nope/read").send({ upTo: id }).expect(400);
    for (const body of [undefined, {}, { upTo: "" }, { upTo: "nope" }, { upTo: "a".repeat(12) },
        { upTo: 5 }, { upTo: [id] }, { upTo: { $gt: "" } }]) {
        await al.agent.post(`/chat/${bo.id}/read`).send(body).expect(400);
    }
    await read(al, cy, id).expect(403);
    await read(al, al, id).expect(403);
    await request(app).post(`/chat/${bo.id}/read`).send({ upTo: id }).expect(401);
    await request(app).get("/chat/unread").expect(401);
});

test("a conversation with unread messages is one notification, without the text", async () => {
    const [al, bo] = await people("Al", "Bo");
    await send(bo, al, "secret one");
    const newest = await send(bo, al, "secret two");

    const listed = await notifications(al);
    assert.equal(listed.total, 1);
    const [item] = listed.data;
    assert.deepEqual(Object.keys(item).sort(), ["_id", "count", "createdAt", "type", "user"]);
    assert.deepEqual([item._id, item.type, item.count, item.createdAt], [bo.id, "message", 2, newest.createdAt]);
    assert.deepEqual(Object.keys(item.user).sort(), ["_id", "firstName", "lastName", "username"]);
    assert.equal(item.user._id, bo.id);
    assert.doesNotMatch(JSON.stringify(listed), /secret/);
    assert.deepEqual(await notifications(bo), NONE);

    await read(al, bo, newest._id).expect(200);
    assert.deepEqual(await notifications(al), NONE);
});

test("message notifications are ordered and capped with the other kinds", async () => {
    const [al, bo] = await people("Al", "Bo");
    const cy = await createUser("Cy");
    const at = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute));
    const backdate = (model, filter, minute) =>
        model.collection.updateMany(filter, { $set: { createdAt: at(minute) } });

    await send(bo, al);
    await al.agent.get("/chat/" + bo.id).expect(200);
    await backdate(Message, {}, 2);
    await cy.agent.post("/request/send/interested/" + al.id).expect(200);
    await backdate(ConnectionRequest, { status: "interested" }, 1);
    await bo.agent.post("/sprints").send({
        userId: al.id, goal: "Ship it", durationDays: 3,
        tasks: [{ text: "a", assignee: "me" }, { text: "b", assignee: "partner" }]
    }).expect(201);
    await backdate(Sprint, {}, 3);

    const mixed = await notifications(al);
    assert.deepEqual(mixed.data.map((n) => n.type), ["sprintInvitation", "message", "connectionRequest"]);
    assert.equal(mixed.total, 3);

    // 11 more conversations, each with two messages, all newer than the rest
    const senders = await User.insertMany(Array.from({ length: 11 }, (_, i) =>
        ({ firstName: "S" + i, emailId: `s${i}@example.com`, googleId: "g" + i })));
    await ConnectionRequest.insertMany(senders.map(({ _id }) => ({ fromUserId: al.id, toUserId: _id, status: "accepted" })));
    await Message.insertMany(senders.flatMap(({ _id }, i) => [0, 1].map(() =>
        ({ fromUserId: _id, toUserId: al.id, text: "hi", unread: true, createdAt: at(10 + i) }))), { timestamps: false });

    const many = await notifications(al);
    assert.deepEqual([many.data.length, many.total], [10, 14]);
    assert.deepEqual(many.data.map((n) => n.user.firstName), Array.from({ length: 10 }, (_, i) => "S" + (10 - i)));
    assert.ok(many.data.every((n) => n.type === "message" && n.count === 2));
    assert.equal((await unread(al)).total, 23);
});

test("the seed leaves the last chat message unread, and never marks an existing chat", async () => {
    await seed();
    const messages = await Message.find().sort({ _id: 1 }).lean();
    assert.deepEqual(messages.map((m) => m.unread), [undefined, undefined, undefined, true]);
    const [asha, ravi] = await Promise.all(["asha", "ravi"].map((username) => User.findOne({ username })));
    assert.deepEqual([messages[3].fromUserId, messages[3].toUserId], [asha._id, ravi._id]);

    await Message.updateMany({}, { $unset: { unread: 1 } });
    const seeded = await Message.find().sort({ _id: 1 }).lean();
    await seed();
    assert.deepEqual(await Message.find().sort({ _id: 1 }).lean(), seeded);
});
