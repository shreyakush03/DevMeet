const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const mongoose = require("mongoose");
const { app, request, useDatabase, createUser, connect } = require("./helpers");
const User = require("../src/models/user");
const ConnectionRequest = require("../src/models/connectionRequest");
const Message = require("../src/models/message");
const Project = require("../src/models/project");
const Sprint = require("../src/models/sprint");
const Block = require("../src/models/block");
const Report = require("../src/models/report");
const { reportStore, sprintStore } = require("../src/middlewares/rateLimit");
const { getSprintRecords } = require("../src/utils/sprintRecord");
const { listReports, closeReport } = require("../scripts/reports");
const { seed, cleanSeed } = require("../scripts/seed");

useDatabase();
test.beforeEach(() => Promise.all([reportStore.resetAll(), sprintStore.resetAll()]));

const NO_ID = "a".repeat(24);
const ZERO = { shipped: 0, total: 0, partners: 0, kudos: [] };

const get = async (user, url) => (await user.agent.get(url).expect(200)).body;
const answer = async (pending) => {
    const res = await pending;
    return { status: res.status, body: res.body };
};
const users = async (...names) => {
    const list = [];
    for (const name of names) {
        list.push(await createUser(name));
    }
    return list;
};
const block = (from, to) => from.agent.post("/blocks").send({ userId: to.id }).expect(200);
const unblock = (from, to) => from.agent.delete("/blocks/" + to.id).expect(200);
const unmatch = (from, to) => from.agent.delete("/connections/" + to.id);
const report = (from, body) => from.agent.post("/reports").send(body);
const send = (from, to, status = "interested") => from.agent.post(`/request/send/${status}/${to.id}`);
const invite = (from, to) => from.agent.post("/sprints").send({
    userId: to.id, goal: "Goal", durationDays: 3,
    tasks: [{ text: "one", assignee: "me" }, { text: "two", assignee: "partner" }]
});
const sprintBetween = (a, b, extra) => Sprint.create({
    inviterId: a.id, inviteeId: b.id, pairKey: Sprint.getPairKey(a.id, b.id),
    goal: "Goal", durationDays: 3,
    tasks: [{ ownerId: a.id, text: "one" }, { ownerId: b.id, text: "two" }], ...extra
});
const project = (owner) => Project.create({ ownerId: owner.id, title: "T", description: "D" });
const ids = (list) => list.map((item) => item._id);

test("blocking, listing and unblocking", async () => {
    const [me, bo, cy] = await users("Me", "Bo", "Cy");
    await User.updateOne({ _id: bo.id }, { photoUrl: "https://example.com/bo.png" });
    assert.deepEqual(await get(me, "/blocks"), { data: [] });
    assert.deepEqual((await block(me, bo)).body, { message: "User blocked" });
    await block(me, cy);
    const { data } = await get(me, "/blocks");
    assert.deepEqual(ids(data), [cy.id, bo.id]);
    assert.deepEqual(data[1], {
        _id: bo.id, firstName: "Bo", lastName: "Test", username: "bo_user", photoUrl: "https://example.com/bo.png"
    });
    // who blocked whom is never told
    assert.deepEqual(await get(bo, "/blocks"), { data: [] });

    // blocking back answers like any other block, and each block is its own
    assert.deepEqual((await block(bo, me)).body, { message: "User blocked" });
    await block(me, bo);
    assert.equal(await Block.countDocuments(), 3);
    assert.ok((await Block.findOne()).createdAt);
    assert.deepEqual((await unblock(me, bo)).body, { message: "User unblocked" });
    await unblock(me, bo);
    await me.agent.delete("/blocks/" + NO_ID).expect(200);
    await me.agent.get("/feed").expect(200).expect((res) => assert.deepEqual(res.body.data, []));
    assert.deepEqual(ids((await get(bo, "/blocks")).data), [me.id]);

    await User.deleteOne({ _id: cy.id });
    assert.deepEqual(await get(me, "/blocks"), { data: [] });
});

test("invalid ids, self and unknown users are refused", async () => {
    const me = await createUser("Me");
    for (const userId of [undefined, null, 5, "", "abc", "g".repeat(24), [NO_ID], { $ne: null }]) {
        const res = await me.agent.post("/blocks").send({ userId }).expect(400);
        assert.deepEqual(res.body, { message: "Invalid userId" });
    }
    await me.agent.post("/blocks").expect(400);
    for (const url of ["/blocks/abc", "/connections/abc"]) {
        assert.deepEqual((await me.agent.delete(url).expect(400)).body, { message: "Invalid userId" });
    }
    for (const userId of [me.id, me.id.toUpperCase()]) {
        const res = await me.agent.post("/blocks").send({ userId }).expect(400);
        assert.deepEqual(res.body, { message: "You can't block yourself" });
    }
    const unknown = await me.agent.post("/blocks").send({ userId: NO_ID }).expect(404);
    assert.deepEqual(unknown.body, { message: "User not found" });
    assert.equal(await Block.countDocuments(), 0);
});

test("the new routes need a login", async () => {
    for (const [method, url] of [
        ["get", "/blocks"], ["post", "/blocks"], ["delete", "/blocks/" + NO_ID],
        ["delete", "/connections/" + NO_ID], ["post", "/reports"]
    ]) {
        await request(app)[method](url).expect(401);
    }
});

test("errors answer 500 and log only their name", async (t) => {
    const me = await createUser("Me");
    const log = t.mock.method(console, "error", () => {});
    t.mock.method(Block, "find", () => { throw new TypeError("secret@example.com"); });
    const res = await me.agent.get("/blocks").expect(500);
    assert.deepEqual(res.body, { message: "Please try again later" });
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["Safety request failed: TypeError"]]);
});

test("concurrent blocks of one user add it once", async () => {
    const [me, bo] = await users("Me", "Bo");
    const results = await Promise.all(Array.from({ length: 8 }, () => me.agent.post("/blocks").send({ userId: bo.id })));
    assert.deepEqual(results.map((res) => res.status), Array(8).fill(200));
    assert.equal(await Block.countDocuments(), 1);
});

// everything one user can learn about another, whose id is given
const probe = async (me, otherId) => {
    const upTo = NO_ID;
    return {
        send: await answer(me.agent.post("/request/send/interested/" + otherId)),
        ignore: await answer(me.agent.post("/request/send/ignored/" + otherId)),
        chat: await answer(me.agent.get("/chat/" + otherId)),
        write: await answer(me.agent.post("/chat/" + otherId).send({ text: "hi" })),
        read: await answer(me.agent.post(`/chat/${otherId}/read`).send({ upTo })),
        sprint: await answer(invite(me, { id: otherId })),
        unmatch: await answer(me.agent.delete("/connections/" + otherId))
    };
};
const LISTS = [
    "/feed", "/feed/projects", "/user/connection", "/user/requests/received",
    "/chat/unread", "/notifications", "/sprints"
];
const lists = async (me) => {
    const result = {};
    for (const url of LISTS) {
        result[url] = await get(me, url);
    }
    return result;
};
const EMPTY = {
    "/feed": { data: [] },
    "/feed/projects": { data: [], nextCursor: null },
    "/user/connection": { data: [] },
    "/user/requests/received": { message: "All the interested requests", data: [] },
    "/chat/unread": { data: [], total: 0 },
    "/notifications": { data: [], total: 0 },
    "/sprints": { data: [], nextCursor: null }
};
const SPRINT_ROUTES = [
    ["get", ""], ["post", "/accept"], ["post", "/decline"], ["post", "/seen"], ["post", "/cancel"],
    ["post", "/leave"], ["patch", "/tasks/" + NO_ID, { done: true }], ["post", "/check-ins", { text: "hi" }], ["post", "/ship"]
];

// for each side: the other one is a match, a sender, an inviter or an answerer
const assertHidden = async (me, other) => {
    assert.deepEqual(await lists(me), EMPTY);
    const real = await probe(me, other.id);
    assert.deepEqual(real, await probe(me, NO_ID));
    assert.equal(real.send.status, 404);
    assert.equal(real.chat.status, 403);
    assert.equal(real.sprint.status, 403);
    assert.deepEqual(real.unmatch, { status: 404, body: { message: "Connection not found" } });
};

for (const [name, blockedByMe] of [["the blocker", true], ["the blocked one", false]]) {
    test(`a match is hidden from ${name} everywhere`, async () => {
        const [me, other] = await users("Me", "Other");
        await connect(me, other);
        for (const [from, to] of [[me, other], [other, me]]) {
            await from.agent.post("/chat/" + to.id).send({ text: "hi" }).expect(201);
        }
        await project(me);
        await project(other);
        await User.updateMany({}, { isPublic: true });
        const sprints = [
            await sprintBetween(me, other, { status: "shipped" }),
            await sprintBetween(other, me, { status: "declined", unseenAnswerAt: new Date() }),
            await sprintBetween(me, other, { status: "declined", unseenAnswerAt: new Date() }),
            await sprintBetween(other, me)
        ];
        const before = await lists(me);
        assert.equal(before["/notifications"].total, 3);
        assert.equal(before["/chat/unread"].total, 1);
        assert.equal(before["/sprints"].data.length, 4);

        await (blockedByMe ? block(me, other) : block(other, me));
        for (const [viewer, hidden] of [[me, other], [other, me]]) {
            const mine = await lists(viewer);
            // their own project is never in their own feed
            assert.deepEqual(mine, EMPTY);
            await assertHidden(viewer, hidden);
            for (const sprint of sprints) {
                // valid bodies, so that both get as far as looking for the sprint
                for (const [method, suffix, body = {}] of SPRINT_ROUTES) {
                    const res = await answer(viewer.agent[method](`/sprints/${sprint.id}${suffix}`).send(body));
                    const missing = await answer(viewer.agent[method](`/sprints/${NO_ID}${suffix}`).send(body));
                    assert.deepEqual(res, missing, method + suffix);
                    assert.equal(res.status, 404);
                }
            }
        }
        // nothing but the open sprint changed
        assert.equal((await ConnectionRequest.findOne()).status, "accepted");
        assert.equal(await Message.countDocuments({ unread: true }), 2);

        await (blockedByMe ? unblock(me, other) : unblock(other, me));
        const after = await lists(me);
        assert.deepEqual(ids(after["/user/connection"].data), [other.id]);
        assert.equal(after["/chat/unread"].total, 1);
        assert.equal(after["/feed/projects"].data.length, 1);
        assert.equal(after["/sprints"].data.length, 4);
        assert.equal((await get(me, "/chat/" + other.id)).data.length, 2);
        await me.agent.post("/chat/" + other.id).send({ text: "back" }).expect(201);
    });

    test(`requests and public projects are hidden from ${name}`, async () => {
        const [me, sender, stranger] = await users("Me", "Sender", "Stranger");
        const sent = await send(sender, me).expect(200);
        await project(sender);
        await project(stranger);
        await User.updateMany({}, { isPublic: true });
        for (const other of [sender, stranger]) {
            await (blockedByMe ? block(me, other) : block(other, me));
        }
        assert.deepEqual(await lists(me), EMPTY);
        for (const status of ["accepted", "rejected"]) {
            const res = await answer(me.agent.post(`/request/review/${status}/${sent.body.data._id}`));
            assert.deepEqual(res, await answer(me.agent.post(`/request/review/${status}/${NO_ID}`)));
            assert.equal(res.status, 404);
        }
        for (const other of [sender, stranger]) {
            const res = await answer(send(me, other));
            assert.deepEqual(res, await answer(send(me, { id: NO_ID })));
        }
        assert.equal((await ConnectionRequest.findOne()).status, "interested");
        assert.equal(await ConnectionRequest.countDocuments(), 1);
    });
}

test("pages stay full when blocked users are skipped", async () => {
    const [me, a, b, c, d] = await users("Me", "Aa", "Bb", "Cc", "Dd");
    for (const other of [a, b, c, d]) {
        await project(other);
    }
    await User.updateMany({}, { isPublic: true });
    await block(me, a);
    await block(d, me);
    assert.deepEqual(ids((await get(me, "/feed?limit=2")).data), [b.id, c.id]);
    assert.deepEqual((await get(me, "/feed?limit=2&page=2")).data, []);
    const projects = await get(me, "/feed/projects?limit=2");
    assert.deepEqual(projects.data.map((p) => p.owner._id), [c.id, b.id]);
    assert.equal(projects.nextCursor, null);

    const shipped = { status: "shipped" };
    const first = await sprintBetween(me, b, shipped);
    const second = await sprintBetween(c, me, shipped);
    await sprintBetween(me, a, shipped);
    await sprintBetween(d, me, shipped);
    const sprints = await get(me, "/sprints?limit=2");
    assert.deepEqual(ids(sprints.data), [second.id, first.id]);
    assert.equal(sprints.nextCursor, null);
});

test("notification lists and counts skip blocked users only", async () => {
    const [me, ...others] = await users("Me", "Aa", "Bb");
    const [kept, blocked] = others;
    for (const other of others) {
        await send(other, me).expect(200);
        await sprintBetween(other, me);
    }
    assert.equal((await get(me, "/notifications")).total, 4);
    await block(blocked, me);
    const { data, total } = await get(me, "/notifications");
    assert.equal(total, 2);
    assert.deepEqual(data.map((n) => n.user._id), [kept.id, kept.id]);
});

for (const [name, run] of [
    ["a block", (a, b) => block(a, b)],
    ["a report with block", (a, b) => report(a, { userId: b.id.toUpperCase(), reason: "spam", block: true }).expect(201)],
    ["an unmatch", (a, b) => a.agent.delete("/connections/" + b.id.toUpperCase()).expect(200)]
]) {
    test(`${name} cancels an open sprint without touching track records`, async () => {
        const [me, bo, cy] = await users("Me", "Bo", "Cy");
        await connect(me, bo);
        await connect(cy, me);
        const day = 24 * 60 * 60 * 1000;
        for (const status of ["invited", "active"]) {
            await Sprint.deleteMany({});
            await ConnectionRequest.updateMany({}, { status: "accepted" });
            await Block.deleteMany({});
            const open = await sprintBetween(bo, me, {
                status, unseenAnswerAt: new Date(), endsAt: new Date(Date.now() + day)
            });
            const done = await sprintBetween(me, bo, { status: "shipped" });
            const other = await sprintBetween(me, cy);
            await run(me, bo);

            const cancelled = await Sprint.findById(open.id).lean();
            assert.equal(cancelled.status, "cancelled");
            assert.ok(cancelled.finishedAt);
            assert.equal("unseenAnswerAt" in cancelled, false);
            assert.equal((await Sprint.findById(done.id)).status, "shipped");
            assert.equal((await Sprint.findById(other.id)).status, "invited");
            const records = await getSprintRecords([bo.id, me.id]);
            assert.deepEqual(records.get(bo.id), { shipped: 1, total: 1, partners: 1, kudos: [] });
            assert.deepEqual(records.get(me.id), { shipped: 1, total: 1, partners: 1, kudos: [] });
        }
        assert.notDeepEqual((await getSprintRecords([bo.id])).get(bo.id), ZERO);
    });
}

test("a sprint that had already run out stays expired when blocking", async () => {
    const [me, bo] = await users("Me", "Bo");
    const sprint = await sprintBetween(me, bo, { status: "active", endsAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) });
    await block(me, bo);
    assert.equal((await Sprint.findById(sprint.id)).status, "expired");
});

test("an invitation overtaken by a block is withdrawn", async (t) => {
    const [me, bo] = await users("Me", "Bo");
    await connect(me, bo);
    const create = Sprint.create.bind(Sprint);
    // the block lands after the first check, and finds no sprint to cancel yet
    t.mock.method(Sprint, "create", async (doc) => {
        await Block.create({ blockerId: bo.id, blockedId: me.id });
        return create(doc);
    });
    await invite(me, bo).expect(403);
    assert.equal(await Sprint.countDocuments(), 0);
});

test("unmatching removes the connection and keeps the two apart", async () => {
    const [me, bo, stranger] = await users("Me", "Bo", "Stranger");
    await connect(me, bo);
    // a second accepted row the other way round, as concurrent requests can leave
    await ConnectionRequest.create({ fromUserId: bo.id, toUserId: me.id, status: "accepted" });
    await me.agent.post("/chat/" + bo.id).send({ text: "hi" }).expect(201);
    const finished = await sprintBetween(me, bo, { status: "shipped" });

    for (const other of [stranger, { id: NO_ID }, me]) {
        const res = await unmatch(me, other).expect(404);
        assert.deepEqual(res.body, { message: "Connection not found" });
    }
    assert.deepEqual((await unmatch(bo, me).expect(200)).body, { message: "Connection removed" });
    await unmatch(bo, me).expect(404);
    await unmatch(me, bo).expect(404);

    assert.deepEqual((await ConnectionRequest.find()).map((row) => row.status), ["rejected", "rejected"]);
    for (const [user, other] of [[me, bo], [bo, me]]) {
        assert.deepEqual((await get(user, "/user/connection")).data, []);
        assert.equal(ids((await get(user, "/feed")).data).includes(other.id), false);
        await send(user, other).expect(400);
        await user.agent.get("/chat/" + other.id).expect(403);
        await invite(user, other).expect(403);
        await user.agent.get("/sprints/" + finished.id).expect(200);
        assert.equal((await get(user, "/chat/unread")).total, 0);
    }
    assert.equal(await Message.countDocuments(), 1);
});

test("a pending request is not a connection", async () => {
    const [me, bo] = await users("Me", "Bo");
    await send(me, bo).expect(200);
    await unmatch(me, bo).expect(404);
    assert.equal((await ConnectionRequest.findOne()).status, "interested");
});

test("a report is stored, and blocks only when asked to", async () => {
    const [me, bo] = await users("Me", "Bo");
    const res = await report(me, { userId: bo.id, reason: "other", details: "  Rude  " }).expect(201);
    assert.deepEqual(res.body, { message: "Report sent. Thank you" });
    await report(me, { userId: bo.id, reason: "spam", details: "  ", block: false }).expect(201);
    const [first, second] = await Report.find().sort({ _id: 1 }).lean();
    assert.equal(first.details, "Rude");
    assert.equal(first.status, "open");
    assert.equal(String(first.reporterId), me.id);
    assert.equal(String(first.reportedId), bo.id);
    assert.equal(second.details, undefined);
    assert.equal(await Block.countDocuments(), 0);

    // the reported one isn't told
    assert.equal((await get(bo, "/notifications")).total, 0);
    await report(me, { userId: bo.id, reason: "underage", block: true }).expect(201);
    assert.deepEqual(ids((await get(me, "/blocks")).data), [bo.id]);
    // reporting still works across the block, both ways
    await report(me, { userId: bo.id, reason: "harassment", block: true }).expect(201);
    await report(bo, { userId: me.id, reason: "fake_profile" }).expect(201);
    await report(bo, { userId: me.id, reason: "inappropriate", details: "x".repeat(1000) + "  " }).expect(201);
    assert.equal(await Report.countDocuments(), 6);
});

test("invalid reports are refused with a message, and store nothing", async () => {
    const [me, bo] = await users("Me", "Bo");
    const good = { userId: bo.id, reason: "spam" };
    const cases = [
        [{ ...good, userId: "abc" }, /Invalid userId/],
        [{ reason: "spam" }, /Invalid userId/],
        [{ userId: bo.id }, /reason must be one of spam/],
        [{ ...good, reason: "boring" }, /reason must be one of/],
        [{ ...good, reason: ["spam"] }, /reason must be one of/],
        [{ ...good, details: 5 }, /details must be text/],
        [{ ...good, details: null }, /details must be text/],
        [{ ...good, details: "x".repeat(1001) }, /up to 1000/],
        [{ ...good, reason: "other" }, /what happened/],
        [{ ...good, reason: "other", details: "   " }, /what happened/],
        [{ ...good, block: "true" }, /block must be true or false/],
        [{ ...good, status: "closed" }, /Unknown field: status/],
        [[good], /JSON object/]
    ];
    for (const [body, message] of cases) {
        reportStore.resetAll();
        const res = await report(me, body).expect(400);
        assert.match(res.body.message, message, JSON.stringify(body));
    }
    reportStore.resetAll();
    await me.agent.post("/reports").expect(400);
    const self = await report(me, { ...good, userId: me.id, block: true }).expect(400);
    assert.deepEqual(self.body, { message: "You can't report yourself" });
    const unknown = await report(me, { ...good, userId: NO_ID, block: true }).expect(404);
    assert.deepEqual(unknown.body, { message: "User not found" });
    assert.equal(await Report.countDocuments(), 0);
    assert.equal(await Block.countDocuments(), 0);
});

test("ten reports an hour for each user", async () => {
    const [me, bo] = await users("Me", "Bo");
    for (let i = 0; i < 10; i++) {
        await report(me, { userId: bo.id, reason: "spam" }).expect(201);
    }
    const res = await report(me, { userId: bo.id, reason: "spam" }).expect(429);
    assert.deepEqual(res.body, { message: "Too many reports. Please try again later" });
    await report(bo, { userId: me.id, reason: "spam" }).expect(201);
    assert.equal(await Report.countDocuments(), 11);
});

test("the reports script lists the open ones, oldest first, and closes them", async () => {
    const [me, bo, cy] = await users("Me", "Bo", "Cy");
    assert.deepEqual(await listReports(), []);
    await report(me, { userId: bo.id, reason: "other", details: "a\u001b[2J\r\n\u009bb\u202Ec\u2028d" }).expect(201);
    await report(cy, { userId: bo.id, reason: "spam" }).expect(201);
    await report(bo, { userId: cy.id, reason: "spam" }).expect(201);
    await User.deleteOne({ _id: cy.id });

    const [first, second, third] = await listReports();
    const stored = await Report.findOne().sort({ _id: 1 });
    assert.equal(first, [
        `Report ${stored.id}`,
        `  Date:     ${stored.createdAt.toISOString()}`,
        "  Reason:   other",
        "  Details:  a [2J b c d",
        `  Reporter: me_user ${me.id}`,
        `  Reported: bo_user ${bo.id}`,
        "  Open reports against this person: 2"
    ].join("\n"));
    assert.ok(second.includes(`Reporter: (deleted account) ${cy.id}`));
    assert.ok(third.includes("against this person: 1"));
    assert.doesNotMatch(first + second + third, /@/);

    assert.equal(await closeReport(stored.id), true);
    for (const id of [stored.id, NO_ID, "abc"]) {
        assert.equal(await closeReport(id), false);
    }
    const left = await listReports();
    assert.equal(left.length, 2);
    assert.ok(left[0].includes("against this person: 1"));
});

// from an empty directory and with the variables set, so that no .env file is used
const runScript = async (t, ...args) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "devtinder-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const { host, port, name } = mongoose.connection;
    const child = spawn(process.execPath, [path.join(__dirname, "..", "scripts", "reports.js"), ...args], {
        cwd,
        env: { ...process.env, DB_CONNECTION_STRING: `mongodb://${host}:${port}/${name}` }
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (data) => { output += data; });
    }
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { code, output };
};

test("the reports script runs from the command line", { timeout: 60000 }, async (t) => {
    const [me, bo] = await users("Me", "Bo");
    await report(me, { userId: bo.id, reason: "spam" }).expect(201);
    const { id } = await Report.findOne();

    const listed = await runScript(t);
    assert.equal(listed.code, 0, listed.output);
    assert.ok(listed.output.includes("Report " + id));
    assert.doesNotMatch(listed.output, /mongodb|@/);
    assert.equal((await runScript(t, "--close")).code, 1);
    assert.equal((await runScript(t, "--close", id)).code, 0);
    assert.equal((await runScript(t, "--close", id)).code, 1);
    assert.match((await runScript(t)).output, /No open reports/);
});

test("cleaning the seed removes the dummies' blocks and reports", async () => {
    const [real, other] = await users("Real", "Other");
    await seed();
    const dummy = await User.findOne({ emailId: "asha@devmeet.test" });
    await Block.create({ blockerId: real.id, blockedId: dummy.id });
    await Block.create({ blockerId: dummy.id, blockedId: other.id });
    await Report.create({ reporterId: real.id, reportedId: dummy.id, reason: "spam" });
    await Report.create({ reporterId: dummy.id, reportedId: real.id, reason: "spam" });
    await Block.create({ blockerId: real.id, blockedId: other.id });
    await Report.create({ reporterId: real.id, reportedId: other.id, reason: "spam" });
    await cleanSeed();
    assert.equal(await Block.countDocuments(), 1);
    assert.equal(await Report.countDocuments(), 1);
});
