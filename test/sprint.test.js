const test = require("node:test");
const assert = require("node:assert/strict");
const { app, request, useDatabase, createUser, connect } = require("./helpers");
const Sprint = require("../src/models/sprint");
const User = require("../src/models/user");
const ConnectionRequest = require("../src/models/connectionRequest");
const { sprintStore } = require("../src/middlewares/rateLimit");
const { getSprintRecords } = require("../src/utils/sprintRecord");

useDatabase();
test.beforeEach(() => sprintStore.resetAll());

const { DAY_MS } = Sprint;
const HOUR_MS = 60 * 60 * 1000;
const ZERO = { shipped: 0, total: 0, partners: 0 };
const NO_ID = "a".repeat(24);

const pair = async (a = "Al", b = "Bo") => {
    const users = [await createUser(a), await createUser(b)];
    await connect(...users);
    return users;
};
const body = (partner, extra = {}) => ({
    userId: partner.id,
    goal: "Ship it",
    durationDays: 7,
    tasks: [{ text: "Mine", assignee: "me" }, { text: "Yours", assignee: "partner" }],
    ...extra
});
const invite = async (from, to, extra) => (await from.agent.post("/sprints").send(body(to, extra)).expect(201)).body.data;
const act = (user, sprint, action, data) => user.agent.post(`/sprints/${sprint._id}/${action}`).send(data);
const view = async (user, sprint) => (await user.agent.get("/sprints/" + sprint._id).expect(200)).body.data;
const tick = async (user, sprint, done = true) => {
    const task = (await view(user, sprint)).tasks.find((t) => t.isMine);
    return user.agent.patch(`/sprints/${sprint._id}/tasks/${task._id}`).send({ done });
};
const start = async (a, b) => {
    const sprint = await invite(a, b);
    await act(b, sprint, "accept").expect(200);
    return sprint;
};
const finishTasks = async (a, b, sprint) => {
    for (const user of [a, b]) {
        assert.equal((await tick(user, sprint)).status, 200);
    }
};
const ship = async (a, b) => {
    const sprint = await start(a, b);
    await finishTasks(a, b, sprint);
    await act(a, sprint, "ship").expect(200);
    await act(b, sprint, "ship").expect(200);
    return sprint;
};
const endedAgo = (sprint, ms) => Sprint.updateOne({ _id: sprint._id }, { endsAt: new Date(Date.now() - ms) });
const record = async (user) => (await user.agent.get("/profile/view").expect(200)).body.sprintRecord;

test("a sprint goes from invitation to shipped", async () => {
    const [al, bo] = await pair();
    await User.updateOne({ _id: bo.id }, { photoUrl: "https://example.com/bo.png" });
    const sprint = await invite(al, bo, { goal: "  Ship it  " });
    assert.equal(sprint.status, "invited");
    assert.equal(sprint.goal, "Ship it");
    assert.equal(sprint.isInviter, true);
    assert.equal(sprint.startsAt, null);
    assert.equal(sprint.endsAt, null);
    assert.deepEqual(sprint.tasks.map((t) => [t.text, t.isMine, t.done]), [["Mine", true, false], ["Yours", false, false]]);
    assert.deepEqual((await view(bo, sprint)).tasks.map((t) => t.isMine), [false, true]);

    const started = (await act(bo, sprint, "accept").expect(200)).body.data;
    assert.equal(started.status, "active");
    assert.equal(started.isInviter, false);
    assert.equal(new Date(started.endsAt) - new Date(started.startsAt), 7 * DAY_MS);

    const checked = (await act(al, sprint, "check-ins", { text: "  Started  " }).expect(200)).body.data;
    assert.deepEqual(checked.checkIns.map((c) => [c.text, c.isMine]), [["Started", true]]);
    assert.equal((await view(bo, sprint)).checkIns[0].isMine, false);

    await finishTasks(al, bo, sprint);
    const first = (await act(al, sprint, "ship", { resultUrl: "https://example.com/result" }).expect(200)).body.data;
    assert.equal(first.status, "active");
    assert.equal(first.confirmedByMe, true);
    assert.equal(first.confirmedByPartner, false);
    assert.equal(first.finishedAt, null);
    // confirming twice changes nothing
    assert.equal((await act(al, sprint, "ship").expect(200)).body.data.status, "active");

    const done = (await act(bo, sprint, "ship").expect(200)).body.data;
    assert.equal(done.status, "shipped");
    assert.equal(done.confirmedByMe && done.confirmedByPartner, true);
    assert.equal(done.resultUrl, "https://example.com/result");
    assert.ok(done.finishedAt);
    assert.deepEqual(await record(al), { shipped: 1, total: 1, partners: 1 });
    assert.deepEqual(await record(bo), { shipped: 1, total: 1, partners: 1 });
});

test("responses have no private fields", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    await act(al, sprint, "check-ins", { text: "hi" }).expect(200);
    const one = await view(al, sprint);
    assert.deepEqual(Object.keys(one).sort(), ["_id", "checkIns", "confirmedByMe", "confirmedByPartner", "createdAt",
        "durationDays", "endsAt", "finishedAt", "goal", "isInviter", "leftByMe", "partner", "resultUrl", "startsAt",
        "status", "tasks"]);
    assert.deepEqual(Object.keys(one.partner).sort(), ["_id", "firstName", "lastName", "username"]);
    assert.deepEqual(Object.keys(one.tasks[0]).sort(), ["_id", "done", "isMine", "text"]);
    assert.deepEqual(Object.keys(one.checkIns[0]).sort(), ["_id", "createdAt", "isMine", "text"]);
    const list = await al.agent.get("/sprints").expect(200);
    assert.doesNotMatch(JSON.stringify([one, list.body]), /example\.com|password|emailId/);

    await User.deleteOne({ _id: bo.id });
    assert.equal((await view(al, sprint)).partner, null);
    assert.equal((await al.agent.get("/sprints").expect(200)).body.data[0].partner, null);
});

test("each action is only for the right member, and hidden from everyone else", async () => {
    const [al, bo] = await pair();
    const eve = await createUser("Eve");
    const sprint = await invite(al, bo);
    const actions = ["accept", "decline", "cancel", "leave", "ship"];
    for (const action of actions) {
        await act(eve, sprint, action).expect(404);
    }
    await act(eve, sprint, "check-ins", { text: "hi" }).expect(404);
    await eve.agent.get("/sprints/" + sprint._id).expect(404);
    assert.deepEqual((await eve.agent.get("/sprints").expect(200)).body.data, []);
    const taskId = sprint.tasks[0]._id;
    await eve.agent.patch(`/sprints/${sprint._id}/tasks/${taskId}`).send({ done: true }).expect(404);

    await act(al, sprint, "accept").expect(403);
    await act(al, sprint, "decline").expect(403);
    await act(bo, sprint, "cancel").expect(403);
    assert.equal((await view(al, sprint)).status, "invited");

    await act(bo, sprint, "accept").expect(200);
    // the partner cannot tick off the inviter's task, nor the other way around
    await bo.agent.patch(`/sprints/${sprint._id}/tasks/${taskId}`).send({ done: true }).expect(403);
    await al.agent.patch(`/sprints/${sprint._id}/tasks/${sprint.tasks[1]._id}`).send({ done: true }).expect(403);
    await al.agent.patch(`/sprints/${sprint._id}/tasks/${NO_ID}`).send({ done: true }).expect(404);
    assert.ok((await view(al, sprint)).tasks.every((t) => !t.done));
});

test("only connections can be invited", async () => {
    const [al, bo, cy] = [await createUser("Al"), await createUser("Bo"), await createUser("Cy")];
    await al.agent.post("/sprints").send(body(bo)).expect(403);
    await al.agent.post("/request/send/interested/" + bo.id).expect(200);
    await al.agent.post("/sprints").send(body(bo)).expect(403);
    await al.agent.post("/sprints").send(body({ id: NO_ID })).expect(403);
    await connect(al, cy);
    await User.deleteOne({ _id: cy.id });
    await al.agent.post("/sprints").send(body(cy)).expect(403);
    assert.equal(await Sprint.countDocuments(), 0);
});

test("invalid requests get 400 with a message", async () => {
    const [al, bo] = await pair();
    const mine = { text: "a", assignee: "me" };
    const theirs = { text: "b", assignee: "partner" };
    const invalid = {
        "no body": undefined,
        "unknown field": body(bo, { status: "active" }),
        "no partner": body(bo, { userId: undefined }),
        "bad partner id": body(bo, { userId: "nope" }),
        "operator as partner": body(bo, { userId: { $ne: null } }),
        "yourself": body(al),
        "no goal": body(bo, { goal: "  " }),
        "long goal": body(bo, { goal: "x".repeat(121) }),
        "number as goal": body(bo, { goal: 5 }),
        "other duration": body(bo, { durationDays: 5 }),
        "duration as text": body(bo, { durationDays: "7" }),
        "one task": body(bo, { tasks: [mine] }),
        "eleven tasks": body(bo, { tasks: [...Array(10).fill(mine), theirs] }),
        "tasks not a list": body(bo, { tasks: "two" }),
        "null task": body(bo, { tasks: [mine, null] }),
        "empty task": body(bo, { tasks: [mine, { ...theirs, text: " " }] }),
        "long task": body(bo, { tasks: [mine, { ...theirs, text: "x".repeat(201) }] }),
        "other assignee": body(bo, { tasks: [mine, { ...theirs, assignee: "them" }] }),
        "unknown task field": body(bo, { tasks: [mine, { ...theirs, done: true }] }),
        "all mine": body(bo, { tasks: [mine, mine] }),
        "all theirs": body(bo, { tasks: [theirs, theirs] })
    };
    for (const [name, data] of Object.entries(invalid)) {
        const res = await al.agent.post("/sprints").send(data);
        assert.equal(res.status, 400, name);
        assert.ok(res.body.message, name);
    }
    assert.equal(await Sprint.countDocuments(), 0);

    const sprint = await invite(al, bo, {
        goal: "x".repeat(120), durationDays: 14,
        tasks: [...Array(9).fill(mine), { ...theirs, text: "x".repeat(200) }]
    });
    await act(bo, sprint, "accept").expect(200);
    const task = `/sprints/${sprint._id}/tasks/${sprint.tasks[0]._id}`;
    for (const data of [undefined, {}, { done: "true" }, { done: true, text: "new" }]) {
        await al.agent.patch(task).send(data).expect(400);
    }
    await al.agent.patch(`/sprints/${sprint._id}/tasks/nope`).send({ done: true }).expect(400);
    for (const data of [undefined, {}, { text: " " }, { text: "x".repeat(501) }, { text: 1 }, { text: "a", day: "2000-01-01" }]) {
        await act(al, sprint, "check-ins", data).expect(400);
    }
    for (const data of [{ resultUrl: "javascript:alert(1)" }, { resultUrl: "example.com" }, { resultUrl: "ftp://example.com" },
        { resultUrl: 1 }, { resultUrl: null }, { resultUrl: "https://example.com/" + "x".repeat(500) }, { status: "shipped" }]) {
        await act(al, sprint, "ship", data).expect(400);
    }
    await al.agent.get("/sprints/nope").expect(400);
    await al.agent.post("/sprints/nope/accept").expect(400);
    await al.agent.get("/sprints?before=nope").expect(400);
    await al.agent.get("/sprints/" + NO_ID).expect(404);
    await al.agent.post(`/sprints/${NO_ID}/leave`).expect(404);
});

test("actions in the wrong state get 409", async () => {
    const [al, bo] = await pair();
    const sprint = await invite(al, bo);
    // what each member may try, and the statuses in which it must be refused
    const attempts = {
        accept: () => act(bo, sprint, "accept"),
        decline: () => act(bo, sprint, "decline"),
        cancel: () => act(al, sprint, "cancel"),
        leave: () => act(al, sprint, "leave"),
        ship: () => act(al, sprint, "ship"),
        checkIn: () => act(al, sprint, "check-ins", { text: "hi" }),
        task: () => al.agent.patch(`/sprints/${sprint._id}/tasks/${sprint.tasks[0]._id}`).send({ done: false })
    };
    const refused = async (names) => {
        const before = await Sprint.findById(sprint._id).lean();
        for (const name of names) {
            const res = await attempts[name]();
            assert.equal(res.status, 409, name + " when " + before.status);
        }
        assert.deepEqual(await Sprint.findById(sprint._id).lean(), before);
    };
    await refused(["leave", "ship", "checkIn", "task"]);
    await act(bo, sprint, "accept").expect(200);
    await refused(["accept", "decline", "cancel", "ship"]);
    for (const status of ["declined", "cancelled", "left", "expired", "shipped"]) {
        await Sprint.updateOne({ _id: sprint._id }, { status });
        await refused(Object.keys(attempts));
    }
});

test("declining, cancelling and leaving end a sprint", async () => {
    const [al, bo] = await pair();
    const declined = await invite(al, bo);
    assert.equal((await act(bo, declined, "decline").expect(200)).body.data.status, "declined");
    const cancelled = await invite(bo, al);
    assert.equal((await act(bo, cancelled, "cancel").expect(200)).body.data.status, "cancelled");
    const left = await start(al, bo);
    const data = (await act(bo, left, "leave").expect(200)).body.data;
    assert.equal(data.status, "left");
    assert.equal(data.leftByMe, true);
    assert.equal((await view(al, left)).leftByMe, false);
    assert.ok(data.finishedAt);
    await invite(al, bo);
});

test("a pair has one open sprint, whoever invites", async () => {
    const [al, bo] = await pair();
    const sprint = await invite(al, bo);
    await al.agent.post("/sprints").send(body(bo)).expect(409);
    await bo.agent.post("/sprints").send(body(al)).expect(409);
    await act(bo, sprint, "accept").expect(200);
    await bo.agent.post("/sprints").send(body(al)).expect(409);
    assert.equal(await Sprint.countDocuments(), 1);
    // the database itself refuses a second one
    const { _id, ...copy } = await Sprint.findById(sprint._id).lean();
    await assert.rejects(Sprint.create({ ...copy, status: "invited" }), { code: 11000 });
});

test("simultaneous invitations for a pair create one sprint", async () => {
    const [al, bo] = await pair();
    const results = await Promise.all([al, bo, al, bo, al].map((from) =>
        from.agent.post("/sprints").send(body(from === al ? bo : al))));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
    assert.equal(await Sprint.countDocuments(), 1);
});

test("simultaneous confirmations ship the sprint", async () => {
    const [al, bo] = await pair();
    for (let i = 0; i < 5; i++) {
        const sprint = await start(al, bo);
        await finishTasks(al, bo, sprint);
        const results = await Promise.all([act(al, sprint, "ship"), act(bo, sprint, "ship")]);
        assert.deepEqual(results.map((r) => r.status), [200, 200]);
        const saved = await Sprint.findById(sprint._id).lean();
        assert.equal(saved.status, "shipped");
        assert.equal(saved.shippedBy.length, 2);
        assert.ok(saved.finishedAt);
    }
});

test("simultaneous check-ins count once per day", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => act(al, sprint, "check-ins", { text: "n" + i })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409]);
    const again = await act(al, sprint, "check-ins", { text: "more" }).expect(409);
    assert.match(again.body.message, /already checked in/);
    await act(bo, sprint, "check-ins", { text: "me too" }).expect(200);

    // yesterday's doesn't block today's
    await Sprint.updateOne({ _id: sprint._id }, { $set: { "checkIns.$[].day": "2000-01-01" } });
    await act(al, sprint, "check-ins", { text: "next day" }).expect(200);
    assert.equal((await view(al, sprint)).checkIns.length, 3);
});

test("shipping needs every task, and reopening one withdraws the confirmations", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    await tick(al, sprint);
    const early = await act(al, sprint, "ship").expect(409);
    assert.match(early.body.message, /tasks/);
    await tick(bo, sprint);
    await act(al, sprint, "ship").expect(200);
    assert.equal((await tick(bo, sprint, false)).status, 200);
    assert.equal((await view(al, sprint)).confirmedByMe, false);
    await act(bo, sprint, "ship").expect(409);
    await tick(bo, sprint);
    assert.equal((await act(bo, sprint, "ship", { resultUrl: "" }).expect(200)).body.data.status, "active");
});

test("overdue sprints expire even if nobody opens them", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);

    // still usable during the two days of grace
    await endedAgo(sprint, 2 * DAY_MS - HOUR_MS);
    await act(al, sprint, "check-ins", { text: "late" }).expect(200);
    assert.deepEqual(await record(al), ZERO);

    await endedAgo(sprint, 2 * DAY_MS + HOUR_MS);
    // only the record is read, never the sprint
    assert.deepEqual(await record(bo), { shipped: 0, total: 1, partners: 0 });
    const saved = await Sprint.findById(sprint._id).lean();
    assert.equal(saved.status, "expired");
    assert.equal(saved.finishedAt - saved.endsAt, 2 * DAY_MS);
});

test("every way of reaching an overdue sprint sees it expired", async () => {
    const [al, bo] = await pair();
    const overdue = async () => {
        await Sprint.deleteMany({});
        const sprint = await start(al, bo);
        await finishTasks(al, bo, sprint);
        await endedAgo(sprint, 3 * DAY_MS);
        return sprint;
    };
    const status = async (sprint) => (await Sprint.findById(sprint._id).lean()).status;

    for (const path of ["leave", "ship", "check-ins"]) {
        const sprint = await overdue();
        await act(al, sprint, path, path === "check-ins" ? { text: "hi" } : {}).expect(409);
        assert.equal(await status(sprint), "expired");
    }
    let sprint = await overdue();
    await al.agent.patch(`/sprints/${sprint._id}/tasks/${sprint.tasks[0]._id}`).send({ done: false }).expect(409);
    sprint = await overdue();
    assert.equal((await view(al, sprint)).status, "expired");
    sprint = await overdue();
    assert.equal((await al.agent.get("/sprints").expect(200)).body.data[0].status, "expired");
    sprint = await overdue();
    await invite(al, bo);
    assert.equal(await status(sprint), "expired");
});

test("records count what each user did", async () => {
    const [al, bo] = await pair();
    const cy = await createUser("Cy");
    await connect(al, cy);
    assert.deepEqual(await record(al), ZERO);

    await act(bo, await invite(al, bo), "decline").expect(200);
    await act(al, await invite(al, bo), "cancel").expect(200);
    const open = await invite(al, bo);
    assert.deepEqual(await record(al), ZERO);
    await act(bo, open, "accept").expect(200);
    assert.deepEqual(await record(al), ZERO);
    await act(al, open, "leave").expect(200);
    assert.deepEqual(await record(al), { shipped: 0, total: 1, partners: 0 });
    assert.deepEqual(await record(bo), ZERO);

    await ship(al, bo);
    await ship(bo, al);
    assert.deepEqual(await record(al), { shipped: 2, total: 3, partners: 1 });
    await ship(cy, al);
    assert.deepEqual(await record(al), { shipped: 3, total: 4, partners: 2 });

    await endedAgo(await start(al, cy), 3 * DAY_MS);
    assert.deepEqual(await record(al), { shipped: 3, total: 5, partners: 2 });
    assert.deepEqual(await record(bo), { shipped: 2, total: 2, partners: 1 });
    assert.deepEqual(await record(cy), { shipped: 1, total: 2, partners: 1 });

    const records = await getSprintRecords([al.id, bo.id, NO_ID]);
    assert.deepEqual(records.get(al.id), { shipped: 3, total: 5, partners: 2 });
    assert.deepEqual(records.get(NO_ID), ZERO);
    assert.equal((await getSprintRecords([])).size, 0);
});

test("records are shown wherever users are", async () => {
    const [al, bo] = await pair();
    await ship(al, bo);
    const [cy, dee] = [await createUser("Cy"), await createUser("Dee")];
    await al.agent.post("/request/send/interested/" + cy.id).expect(200);
    const shipped = { shipped: 1, total: 1, partners: 1 };

    const feed = (await dee.agent.get("/feed").expect(200)).body.data;
    assert.deepEqual(feed.find((u) => u._id === al.id).sprintRecord, shipped);
    assert.deepEqual(feed.find((u) => u._id === cy.id).sprintRecord, ZERO);
    assert.deepEqual(Object.keys(feed.find((u) => u._id === cy.id)).sort(),
        ["_id", "about", "firstName", "lastName", "skills", "sprintRecord", "username"]);

    const [connection] = (await al.agent.get("/user/connection").expect(200)).body.data;
    assert.deepEqual(connection.sprintRecord, shipped);
    assert.equal("emailId" in connection || "password" in connection, false);

    const [received] = (await cy.agent.get("/user/requests/received").expect(200)).body.data;
    assert.deepEqual(received.fromUserId.sprintRecord, shipped);
    assert.equal("emailId" in received.fromUserId || "password" in received.fromUserId, false);
    assert.equal(received.toUserId, cy.id);
    assert.equal(received.status, "interested");

    const profile = (await al.agent.get("/profile/view").expect(200)).body;
    assert.deepEqual(profile.sprintRecord, shipped);
    assert.equal(profile.emailId, al.emailId);
    assert.equal("password" in profile || "emailKey" in profile, false);

    const edited = (await al.agent.patch("/profile/edit").send({ about: "new" }).expect(200)).body.info;
    assert.deepEqual(edited.sprintRecord, shipped);
    assert.equal("password" in edited, false);
    // it is not something a user can set
    await al.agent.patch("/profile/edit").send({ sprintRecord: { shipped: 99 } }).expect(400);
});

test("the list is cursor paginated, newest first", async () => {
    const [al, bo] = await pair();
    for (let i = 1; i <= 22; i++) {
        await Sprint.create({
            inviterId: al.id, inviteeId: bo.id, pairKey: Sprint.getPairKey(al.id, bo.id), goal: String(i),
            durationDays: 3, status: "declined", tasks: [{ ownerId: al.id, text: "a" }, { ownerId: bo.id, text: "b" }]
        });
    }
    const list = async (query = "") => (await bo.agent.get("/sprints" + query).expect(200)).body;
    const first = await list();
    assert.equal(first.data.length, 20);
    assert.equal(first.data[0].goal, "22");
    const rest = await list("?before=" + first.nextCursor);
    assert.deepEqual(rest.data.map((s) => s.goal), ["2", "1"]);
    assert.equal(rest.nextCursor, null);
    assert.equal((await list("?limit=0")).data.length, 1);
    assert.equal((await list("?limit=99")).data.length, 22);
    assert.equal((await list("?limit=22")).nextCursor, null);
});

// inserted directly, as signing everyone up is slow
const connections = async (user, count) => {
    const users = await User.insertMany(Array.from({ length: count }, (_, i) => ({
        firstName: "P" + i, emailId: `p${i}@example.com`, password: "Str0ng!Pass1"
    })));
    await ConnectionRequest.insertMany(users.map((u) => ({ fromUserId: user.id, toUserId: u._id, status: "accepted" })));
    return users.map((u) => ({ id: String(u._id) }));
};

test("a user has at most 10 unanswered invitations", async () => {
    const al = await createUser("Al");
    const others = await connections(al, 11);
    const sent = [];
    for (const other of others.slice(0, 10)) {
        sent.push(await invite(al, other));
    }
    await al.agent.post("/sprints").send(body(others[10])).expect(409);
    await act(al, sent[0], "cancel").expect(200);
    await invite(al, others[10]);
});

test("simultaneous invitations don't pass the cap", async () => {
    const al = await createUser("Al");
    const others = await connections(al, 14);
    for (const other of others.slice(0, 8)) {
        await invite(al, other);
    }
    const results = await Promise.all(others.slice(8).map((other) => al.agent.post("/sprints").send(body(other))));
    assert.ok(results.every((r) => [201, 409].includes(r.status)));
    assert.ok(await Sprint.countDocuments({ status: "invited" }) <= 10);
});

test("each user can send 30 invitations an hour", async () => {
    const [al, bo] = await pair();
    for (let i = 0; i < 30; i++) {
        await al.agent.post("/sprints").send({}).expect(400);
    }
    const res = await al.agent.post("/sprints").send(body(bo)).expect(429);
    assert.ok(res.body.message);
    await bo.agent.post("/sprints").send(body(al)).expect(201);
});

test("invitations are listed for the invitee until they are answered", async () => {
    const [al, bo] = await pair();
    const cy = await createUser("Cy");
    await connect(cy, bo);
    const invitations = async (user) => (await user.agent.get("/sprints/invitations").expect(200)).body;
    assert.deepEqual(await invitations(bo), { data: [], total: 0 });

    const first = await invite(al, bo);
    const second = await invite(cy, bo);
    const listed = await invitations(bo);
    assert.equal(listed.total, 2);
    assert.deepEqual(listed.data.map((s) => s._id), [second._id, first._id]);
    assert.deepEqual(listed.data.map((s) => s.partner.firstName), ["Cy", "Al"]);
    assert.doesNotMatch(JSON.stringify(listed), /example\.com|password/);
    // not for the one who sent it
    assert.equal((await invitations(al)).total, 0);

    await act(bo, first, "accept").expect(200);
    assert.deepEqual((await invitations(bo)).data.map((s) => s._id), [second._id]);
    await act(cy, second, "cancel").expect(200);
    assert.deepEqual(await invitations(bo), { data: [], total: 0 });

    // the list is capped, the total is not
    await Sprint.insertMany(Array.from({ length: 12 }, () => {
        const inviterId = new Sprint()._id;
        return {
            inviterId, inviteeId: bo.id, pairKey: Sprint.getPairKey(inviterId, bo.id), goal: "x", durationDays: 3,
            tasks: [{ text: "a", ownerId: inviterId }, { text: "b", ownerId: bo.id }]
        };
    }));
    const many = await invitations(bo);
    assert.deepEqual([many.data.length, many.total], [10, 12]);
    assert.equal(many.data[0].partner, null);

    await request(app).get("/sprints/invitations").expect(401);
});

test("sprints need a login", async () => {
    await request(app).post("/sprints").send({}).expect(401);
    await request(app).get("/sprints").expect(401);
    await request(app).get("/sprints/" + NO_ID).expect(401);
    for (const action of ["accept", "decline", "cancel", "leave", "check-ins", "ship"]) {
        await request(app).post(`/sprints/${NO_ID}/${action}`).expect(401);
    }
    await request(app).patch(`/sprints/${NO_ID}/tasks/${NO_ID}`).send({ done: true }).expect(401);
});
