const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { setTimeout: sleep } = require("node:timers/promises");
const { io: ioClient } = require("socket.io-client");
const { app, request, PASSWORD, useDatabase, createUser, connect } = require("./helpers");
const Sprint = require("../src/models/sprint");
const User = require("../src/models/user");
const { attachRealtime } = require("../src/realtime");
const { sprintStore, sprintChangeStore } = require("../src/middlewares/rateLimit");
const { getSprintRecords } = require("../src/utils/sprintRecord");

useDatabase();
test.beforeEach(() => Promise.all([sprintStore.resetAll(), sprintChangeStore.resetAll()]));

const { DAY_MS } = Sprint;
const NO_ID = "a".repeat(24);

const pair = async (a = "Al", b = "Bo") => {
    const users = [await createUser(a), await createUser(b)];
    await connect(...users);
    return users;
};
const url = (sprint, path = "") => `/sprints/${sprint._id}${path}`;
const act = (user, sprint, action, data) => user.agent.post(url(sprint, "/" + action)).send(data);
const view = async (user, sprint) => (await user.agent.get(url(sprint)).expect(200)).body.data;
const invite = async (from, to) => (await from.agent.post("/sprints").send({
    userId: to.id, goal: "Ship it", durationDays: 7,
    tasks: [{ text: "Mine", assignee: "me" }, { text: "Yours", assignee: "partner" }]
}).expect(201)).body.data;
const start = async (a, b) => {
    const sprint = await invite(a, b);
    await act(b, sprint, "accept").expect(200);
    return sprint;
};
const addTask = (user, sprint, text = "More") => act(user, sprint, "tasks", { text });
const editTask = (user, sprint, task, data) => user.agent.patch(url(sprint, "/tasks/" + task._id)).send(data);
const deleteTask = (user, sprint, task) => user.agent.delete(url(sprint, "/tasks/" + task._id));
const mine = async (user, sprint) => (await view(user, sprint)).tasks.filter((t) => t.isMine);
const finish = async (a, b, sprint) => {
    for (const user of [a, b]) {
        for (const task of await mine(user, sprint)) {
            await editTask(user, sprint, task, { done: true }).expect(200);
        }
    }
};
const ship = async (a, b) => {
    const sprint = await start(a, b);
    await finish(a, b, sprint);
    await act(a, sprint, "ship").expect(200);
    await act(b, sprint, "ship").expect(200);
    return sprint;
};
const statuses = (results) => results.map((r) => r.status).sort();
const ask = (user, sprint, days = 3) => act(user, sprint, "extension", { days });
const answer = (user, sprint, how) => act(user, sprint, "extension/" + how);
const withdraw = (user, sprint) => user.agent.delete(url(sprint, "/extension"));
// as if the requests so far had been made on another day
const nextDay = (sprint) => Sprint.updateOne({ _id: sprint._id }, { $set: { "extensionRequests.$[].day": "2000-01-01" } });
const endsAt = (sprint, at) => Sprint.updateOne({ _id: sprint._id }, { endsAt: new Date(at) });
const kudos = (user, sprint, tags = ["helpful"]) => act(user, sprint, "kudos", { tags });

test("tasks can be added, renamed and deleted during an active sprint", async () => {
    const [al, bo] = await pair();
    const invited = await invite(al, bo);
    await addTask(al, invited).expect(409);
    await deleteTask(al, invited, invited.tasks[0]).expect(409);
    await editTask(al, invited, invited.tasks[0], { text: "x" }).expect(409);
    await act(bo, invited, "accept").expect(200);
    const sprint = invited;

    await finish(al, bo, sprint);
    await act(bo, sprint, "ship").expect(200);
    const added = (await addTask(al, sprint, "  Docs  ").expect(200)).body;
    assert.equal(added.message, "Task added");
    const [first, second] = added.data.tasks.filter((t) => t.isMine);
    assert.deepEqual([second.text, second.done], ["Docs", false]);
    assert.equal(added.data.confirmedByPartner, false);
    assert.equal((await mine(bo, sprint)).length, 1);

    const renamed = (await editTask(al, sprint, second, { text: " Guide " }).expect(200)).body.data;
    assert.equal(renamed.tasks.find((t) => t._id === second._id).text, "Guide");
    const done = await editTask(al, sprint, first, { text: "x" }).expect(409);
    assert.equal(done.body.message, "Reopen the task to change it");
    await deleteTask(al, sprint, first).expect(409);

    const [theirs] = await mine(bo, sprint);
    await editTask(al, sprint, theirs, { text: "x" }).expect(403);
    await deleteTask(al, sprint, theirs).expect(403);
    await deleteTask(al, sprint, { _id: NO_ID }).expect(404);
    await deleteTask(al, sprint, { _id: "nope" }).expect(400);
    for (const data of [{}, { text: " " }, { text: "x".repeat(201) }, { text: 1 }, { text: "a", done: true }, { title: "a" }]) {
        await editTask(al, sprint, second, data).expect(400);
        await act(al, sprint, "tasks", data).expect(400);
    }
    await act(al, sprint, "tasks", { text: "a", assignee: "partner" }).expect(400);

    // only confirmations that were somehow left behind are there to withdraw
    await Sprint.updateOne({ _id: sprint._id }, { shippedBy: [bo.id] });
    const deleted = (await deleteTask(al, sprint, second).expect(200)).body.data;
    assert.deepEqual(deleted.tasks.map((t) => t._id), [first._id, theirs._id]);
    assert.equal(deleted.confirmedByPartner, false);
    await editTask(al, sprint, first, { done: false }).expect(200);
    const last = await deleteTask(al, sprint, first).expect(409);
    assert.equal(last.body.message, "Each of you needs at least one task");
});

test("simultaneous additions and deletions keep the task limits", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    const added = await Promise.all(Array.from({ length: 12 }, (_, i) => addTask(i % 2 ? al : bo, sprint)));
    assert.equal(added.filter((r) => r.status === 200).length, 8);
    assert.equal(added.filter((r) => r.status === 409).length, 4);
    assert.equal((await view(al, sprint)).tasks.length, 10);

    const own = await mine(al, sprint);
    const deleted = await Promise.all(own.map((task) => deleteTask(al, sprint, task)));
    assert.equal(deleted.filter((r) => r.status === 200).length, own.length - 1);
    assert.equal(deleted.filter((r) => r.status === 409).length, 1);
    assert.equal((await mine(al, sprint)).length, 1);
});

test("more time is asked by one and answered by the other", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    const before = await view(al, sprint);
    assert.deepEqual([before.extension, before.extensionsLeft], [null, 2]);
    await answer(bo, sprint, "accept").expect(409);
    await withdraw(al, sprint).expect(409);
    for (const data of [undefined, {}, { days: 2 }, { days: "3" }, { days: 3, x: 1 }]) {
        await act(al, sprint, "extension", data).expect(400);
    }

    const asked = (await ask(al, sprint).expect(200)).body.data.extension;
    assert.deepEqual([asked.days, asked.status, asked.isMine], [3, "pending", true]);
    assert.ok(asked.requestedAt);
    assert.equal((await view(bo, sprint)).extension.isMine, false);
    await ask(bo, sprint).expect(409);
    await answer(al, sprint, "accept").expect(403);
    await answer(al, sprint, "decline").expect(403);
    await withdraw(bo, sprint).expect(403);

    const accepted = (await answer(bo, sprint, "accept").expect(200)).body.data;
    assert.equal(new Date(accepted.endsAt) - new Date(before.endsAt), 3 * DAY_MS);
    assert.deepEqual([accepted.extension, accepted.extensionsLeft], [null, 1]);

    // once a day each, also after a decline or a withdrawal
    const again = await ask(al, sprint).expect(409);
    assert.match(again.body.message, /once a day/);
    await ask(bo, sprint, 1).expect(200);
    const declined = (await answer(al, sprint, "decline").expect(200)).body.data;
    assert.equal(declined.extension, null);
    assert.equal((await view(bo, sprint)).extension.status, "declined");
    await answer(al, sprint, "accept").expect(409);
    await withdraw(bo, sprint).expect(409);
    await ask(bo, sprint).expect(409);
    await nextDay(sprint);
    await ask(bo, sprint, 7).expect(200);
    assert.equal((await withdraw(bo, sprint).expect(200)).body.data.extension, null);
    await ask(bo, sprint).expect(409);
    await nextDay(sprint);
    await ask(bo, sprint, 1).expect(200);
    await answer(al, sprint, "accept").expect(200);

    await nextDay(sprint);
    const full = await ask(al, sprint).expect(409);
    assert.match(full.body.message, /2 times/);
    assert.equal((await view(al, sprint)).extensionsLeft, 0);
});

test("more time works in the grace period, counting from now, and not after it", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    await endsAt(sprint, Date.now() - DAY_MS);
    await ask(al, sprint, 1).expect(200);
    const before = Date.now();
    const data = (await answer(bo, sprint, "accept").expect(200)).body.data;
    const left = new Date(data.endsAt) - before;
    assert.ok(left >= DAY_MS && left < DAY_MS + 60 * 1000, String(left));

    await nextDay(sprint);
    await ask(al, sprint).expect(200);
    await endsAt(sprint, Date.now() - 3 * DAY_MS);
    await answer(bo, sprint, "accept").expect(409);
    await ask(bo, sprint).expect(409);
    assert.equal((await view(al, sprint)).extension, null);
});

test("simultaneous requests and answers count once", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    assert.deepEqual(statuses(await Promise.all([ask(al, sprint), ask(bo, sprint)])), [200, 409]);
    const saved = await Sprint.findById(sprint._id).lean();
    const other = String(saved.extension.requestedBy) === al.id ? bo : al;

    const results = await Promise.all([answer(other, sprint, "accept"), answer(other, sprint, "accept")]);
    assert.deepEqual(statuses(results), [200, 409]);
    const after = await Sprint.findById(sprint._id).lean();
    assert.equal(after.extensionsUsed, 1);
    assert.equal(after.endsAt - saved.endsAt, 3 * DAY_MS);
});

test("kudos are given once each, after shipping", async () => {
    const [al, bo] = await pair();
    const active = await start(al, bo);
    await kudos(al, active).expect(409);
    await act(al, active, "leave").expect(200);
    const sprint = await ship(al, bo);
    for (const tags of [undefined, [], "helpful", ["nice"], ["helpful", "helpful"], ["reliable", "creative", "helpful", "cleanCode"]]) {
        await act(al, sprint, "kudos", { tags }).expect(400);
    }
    await act(al, sprint, "kudos", { tags: ["helpful"], text: "x" }).expect(400);

    const results = await Promise.all([kudos(al, sprint, ["helpful", "reliable"]), kudos(al, sprint)]);
    assert.deepEqual(statuses(results), [200, 409]);
    const again = await kudos(al, sprint).expect(409);
    assert.equal(again.body.message, "You have already given kudos");
    assert.equal((await view(al, sprint)).kudosGiven.length > 0, true);
    assert.deepEqual((await view(bo, sprint)).kudosGiven, []);
    assert.deepEqual((await view(bo, sprint)).kudosReceived, (await view(al, sprint)).kudosGiven);

    await User.deleteOne({ _id: al.id });
    await kudos(bo, sprint).expect(409);
});

test("records show the three tags that the most people gave", async () => {
    const [al, bo] = await pair();
    const cy = await createUser("Cy");
    await connect(al, cy);
    for (let i = 0; i < 2; i++) {
        await kudos(bo, await ship(al, bo), ["helpful", "creative"]).expect(200);
    }
    await kudos(cy, await ship(cy, al), ["helpful", "cleanCode", "reliable"]).expect(200);

    const records = await getSprintRecords([al.id, bo.id]);
    assert.deepEqual(records.get(al.id).kudos,
        [{ tag: "helpful", count: 2 }, { tag: "reliable", count: 1 }, { tag: "cleanCode", count: 1 }]);
    assert.deepEqual(records.get(bo.id).kudos, []);
});

test("sprints from before these features keep working", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    const unset = () => Sprint.collection.updateMany({}, { $unset: { extensionsUsed: 1, extensionRequests: 1, kudos: 1 } });
    await unset();
    const data = await view(al, sprint);
    assert.deepEqual([data.extension, data.extensionsLeft, data.kudosGiven, data.kudosReceived], [null, 2, [], []]);
    await ask(al, sprint).expect(200);
    assert.equal((await answer(bo, sprint, "accept").expect(200)).body.data.extensionsLeft, 1);
    await finish(al, bo, sprint);
    await act(al, sprint, "ship").expect(200);
    await act(bo, sprint, "ship").expect(200);
    await unset();
    assert.deepEqual((await getSprintRecords([al.id])).get(al.id).kudos, []);
    await kudos(al, sprint).expect(200);
});

test("others can't use or see the new routes", async () => {
    const [al, bo] = await pair();
    const eve = await createUser("Eve");
    const sprint = await start(al, bo);
    const attempts = () => [
        addTask(eve, sprint), deleteTask(eve, sprint, sprint.tasks[0]), editTask(eve, sprint, sprint.tasks[0], { text: "x" }),
        ask(eve, sprint), answer(eve, sprint, "accept"), answer(eve, sprint, "decline"), withdraw(eve, sprint), kudos(eve, sprint)
    ];
    for (const res of await Promise.all(attempts())) {
        assert.equal(res.status, 404, res.req.path);
    }
    await ask(al, sprint).expect(200);
    for (const res of await Promise.all(attempts())) {
        assert.equal(res.status, 404, res.req.path);
    }
    await request(app).post(url(sprint, "/tasks")).send({ text: "x" }).expect(401);
    await request(app).delete(url(sprint, "/extension")).expect(401);
    await request(app).post(url(sprint, "/kudos")).send({}).expect(401);
});

test("changes are limited per user", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    for (let i = 0; i < 60; i++) {
        await act(al, sprint, "extension", {}).expect(400);
    }
    const res = await ask(al, sprint).expect(429);
    assert.ok(res.body.message);
    await ask(bo, sprint).expect(200);
});

test("a pending request notifies the member who must answer", async () => {
    const [al, bo] = await pair();
    const sprint = await start(al, bo);
    await ask(al, sprint).expect(200);
    const list = async (user) => (await user.agent.get("/notifications").expect(200)).body;
    const asked = (body) => body.data.filter((n) => n.type === "sprintExtension");

    const { data, total } = await list(bo);
    const [note] = data;
    assert.equal(total, 1);
    assert.deepEqual([note.type, note._id, note.user._id, note.goal, note.durationDays, note.days],
        ["sprintExtension", sprint._id, al.id, "Ship it", 7, 3]);
    assert.equal(note.createdAt, (await view(bo, sprint)).extension.requestedAt);
    assert.equal("emailId" in note.user, false);
    assert.deepEqual(asked(await list(al)), []);

    const gone = async () => {
        const body = await list(bo);
        assert.deepEqual([asked(body), body.total], [[], 0]);
    };
    await endsAt(sprint, Date.now() - DAY_MS);
    assert.equal((await list(bo)).total, 1);
    await endsAt(sprint, Date.now() - 3 * DAY_MS);
    await gone();
    await endsAt(sprint, Date.now() + DAY_MS);
    await User.updateOne({ _id: al.id }, { suspendedAt: new Date() });
    await gone();
    await User.updateOne({ _id: al.id }, { $unset: { suspendedAt: 1 } });
    await answer(bo, sprint, "decline").expect(200);
    await gone();
    await nextDay(sprint);
    await ask(al, sprint).expect(200);
    await bo.agent.post("/blocks").send({ userId: al.id }).expect(200);
    await gone();
});

test("every change tells both members, and nobody else", async (t) => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const io = attachRealtime(server);
    const sockets = [];
    t.after(async () => {
        sockets.forEach((socket) => socket.disconnect());
        await io.close();
    });
    const open = async (user) => {
        const res = await request(app).post("/login").send({ emailId: user.emailId, password: PASSWORD }).expect(200);
        const socket = ioClient("http://localhost:" + server.address().port, {
            extraHeaders: { Cookie: res.headers["set-cookie"][0].split(";")[0] }, transports: ["websocket"], reconnection: false
        });
        sockets.push(socket);
        socket.got = [];
        socket.on("sprint", (data) => socket.got.push(data));
        await new Promise((resolve, reject) => {
            socket.once("connect", resolve);
            socket.once("connect_error", reject);
        });
        return socket;
    };

    const [al, bo] = await pair();
    const eve = await createUser("Eve");
    const tabs = [await open(al), await open(bo)];
    const other = await open(eve);
    let sprint;
    let task;
    const told = async (change) => {
        tabs.forEach((tab) => (tab.got.length = 0));
        const res = await change();
        assert.ok(res.status < 300, res.text);
        sprint ||= res.body.data;
        for (const tab of tabs) {
            for (const end = Date.now() + 5000; !tab.got.length; await sleep(10)) {
                assert.ok(Date.now() < end, "no event");
            }
            assert.deepEqual(tab.got, [{ sprintId: sprint._id }], res.body.message);
        }
        return res.body.data;
    };
    const inviting = () => al.agent.post("/sprints").send({
        userId: bo.id, goal: "Ship it", durationDays: 3, tasks: [{ text: "a", assignee: "me" }, { text: "b", assignee: "partner" }]
    });

    await told(inviting);
    await told(() => act(bo, sprint, "decline"));
    sprint = undefined;
    await told(inviting);
    await told(() => act(al, sprint, "cancel"));
    sprint = undefined;
    await told(inviting);
    await told(() => act(bo, sprint, "accept"));
    await told(() => act(al, sprint, "leave"));
    sprint = undefined;
    await told(inviting);
    await told(() => act(bo, sprint, "accept"));
    task = (await told(() => addTask(al, sprint))).tasks.at(-1);
    await told(() => editTask(al, sprint, task, { text: "c" }));
    await told(() => deleteTask(al, sprint, task));
    await told(() => act(al, sprint, "check-ins", { text: "hi" }));
    await told(() => ask(al, sprint));
    await told(() => withdraw(al, sprint));
    await told(() => ask(bo, sprint));
    await told(() => answer(al, sprint, "decline"));
    await nextDay(sprint);
    await told(() => ask(bo, sprint));
    await told(() => answer(al, sprint, "accept"));
    for (const user of [al, bo]) {
        const [own] = await mine(user, sprint);
        await told(() => editTask(user, sprint, own, { done: true }));
    }
    await told(() => act(al, sprint, "ship"));
    await told(() => act(bo, sprint, "ship"));
    await told(() => kudos(al, sprint));

    // a refused change says nothing
    tabs.forEach((tab) => (tab.got.length = 0));
    await kudos(al, sprint).expect(409);
    await sleep(150);
    assert.deepEqual([...tabs[0].got, ...tabs[1].got, ...other.got], []);
});
