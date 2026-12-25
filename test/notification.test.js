const test = require("node:test");
const assert = require("node:assert/strict");
const { app, request, useDatabase, createUser, connect } = require("./helpers");
const Sprint = require("../src/models/sprint");
const User = require("../src/models/user");
const ConnectionRequest = require("../src/models/connectionRequest");
const { sprintStore } = require("../src/middlewares/rateLimit");

useDatabase();
test.beforeEach(() => sprintStore.resetAll());

const NONE = { data: [], total: 0 };
const list = async (user) => (await user.agent.get("/notifications").expect(200)).body;
const brief = (body) => body.data.map((n) => [n.type, n.user?.firstName]);
const pair = async () => {
    const users = [await createUser("Al"), await createUser("Bo")];
    await connect(...users);
    return users;
};
const invite = async (from, to) => (await from.agent.post("/sprints").send({
    userId: to.id, goal: "Ship it", durationDays: 3,
    tasks: [{ text: "a", assignee: "me" }, { text: "b", assignee: "partner" }]
}).expect(201)).body.data;
const act = (user, sprint, action) => user.agent.post(`/sprints/${sprint._id}/${action}`);

test("an invitation notifies the invitee until it is answered or cancelled", async () => {
    const [al, bo] = await pair();
    assert.deepEqual(await list(bo), NONE);
    const sprint = await invite(al, bo);
    const listed = await list(bo);
    assert.deepEqual(brief(listed), [["sprintInvitation", "Al"]]);
    assert.deepEqual([listed.total, listed.data[0]._id, listed.data[0].goal, listed.data[0].durationDays], [1, sprint._id, "Ship it", 3]);
    assert.deepEqual(await list(al), NONE);

    // looking at it is not an answer
    await bo.agent.get("/sprints/" + sprint._id).expect(200);
    await act(bo, sprint, "seen").expect(404);
    assert.equal((await list(bo)).total, 1);

    await act(al, sprint, "cancel").expect(200);
    assert.deepEqual(await list(bo), NONE);
    assert.deepEqual(await list(al), NONE);
});

test("an answer notifies the inviter until it is seen", async () => {
    const [al, bo] = await pair();
    const cy = await createUser("Cy");
    for (const [answer, type] of [["decline", "sprintDeclined"], ["accept", "sprintAccepted"]]) {
        const sprint = await invite(al, bo);
        const answered = (await act(bo, sprint, answer).expect(200)).body.data;
        assert.equal(answered.hasUnseenAnswer, false);
        assert.deepEqual(brief(await list(al)), [[type, "Bo"]]);
        assert.deepEqual(await list(bo), NONE);
        assert.equal((await al.agent.get("/sprints/" + sprint._id).expect(200)).body.data.hasUnseenAnswer, true);

        // nobody else can mark it
        await act(bo, sprint, "seen").expect(404);
        await act(cy, sprint, "seen").expect(404);
        assert.equal((await list(al)).total, 1);

        await act(al, sprint, "seen").expect(200);
        await act(al, sprint, "seen").expect(200);
        assert.deepEqual(await list(al), NONE);
        assert.equal((await al.agent.get("/sprints/" + sprint._id).expect(200)).body.data.hasUnseenAnswer, false);
    }
});

test("an accepted invitation still reads as accepted after the sprint ends", async () => {
    const [al, bo] = await pair();
    const sprint = await invite(al, bo);
    await act(bo, sprint, "accept").expect(200);
    await act(bo, sprint, "leave").expect(200);
    assert.deepEqual(brief(await list(al)), [["sprintAccepted", "Bo"]]);
});

test("connection requests notify the receiver until they are reviewed", async () => {
    const [al, bo, cy] = [await createUser("Al"), await createUser("Bo"), await createUser("Cy")];
    const first = (await al.agent.post("/request/send/interested/" + cy.id).expect(200)).body.data;
    const second = (await bo.agent.post("/request/send/interested/" + cy.id).expect(200)).body.data;
    assert.deepEqual(brief(await list(cy)), [["connectionRequest", "Bo"], ["connectionRequest", "Al"]]);
    assert.deepEqual(await list(al), NONE);
    await cy.agent.post("/request/review/accepted/" + first._id).expect(200);
    await cy.agent.post("/request/review/rejected/" + second._id).expect(200);
    assert.deepEqual(await list(cy), NONE);

    // being ignored is never revealed
    const di = await createUser("Di");
    await al.agent.post("/request/send/ignored/" + di.id).expect(200);
    assert.deepEqual(await list(di), NONE);
});

test("all kinds are merged newest first, capped at 10 with the full total", async () => {
    const [al, bo] = await pair();
    const cy = await createUser("Cy");
    const answered = await invite(al, bo);
    await cy.agent.post("/request/send/interested/" + al.id).expect(200);
    await act(bo, answered, "decline").expect(200);
    await invite(bo, al);
    const expected = [["sprintInvitation", "Bo"], ["sprintDeclined", "Bo"], ["connectionRequest", "Cy"]];
    const listed = await list(al);
    assert.deepEqual(brief(listed), expected);
    assert.equal(listed.total, 3);
    assert.deepEqual(Object.keys(listed.data[0].user).sort(), ["_id", "firstName", "lastName", "username"]);

    const senders = await User.insertMany(Array.from({ length: 12 }, (_, i) =>
        ({ firstName: "S" + i, emailId: `s${i}@example.com`, googleId: "g" + i })));
    await ConnectionRequest.insertMany(senders.map(({ _id }) => ({ fromUserId: _id, toUserId: al.id, status: "interested" })));
    const many = await list(al);
    assert.deepEqual([many.data.length, many.total], [10, 15]);
    assert.ok(many.data.every((n) => n.type === "connectionRequest"));
});

test("requests from deleted accounts are left out", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    await al.agent.post("/request/send/interested/" + bo.id).expect(200);
    await User.deleteOne({ _id: al.id });
    assert.deepEqual(await list(bo), NONE);
});

test("sprints from before the seen mark notify nobody", async () => {
    const [al, bo] = await pair();
    const sprint = await invite(al, bo);
    await act(bo, sprint, "accept").expect(200);
    await Sprint.collection.updateMany({}, { $unset: { unseenAnswerAt: 1 } });
    assert.deepEqual(await list(al), NONE);
});

test("notifications need a login", async () => {
    await request(app).get("/notifications").expect(401);
    await request(app).post(`/sprints/${"a".repeat(24)}/seen`).expect(401);
});
