const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { setTimeout: sleep } = require("node:timers/promises");
const { io: ioClient } = require("socket.io-client");
const { app, request, PASSWORD, useDatabase, createUser, connect } = require("./helpers");
const { attachRealtime } = require("../src/realtime");
const { hashToken, createToken } = require("../src/utils/verification");
const User = require("../src/models/user");

useDatabase();

// long enough for anything that was going to arrive on this machine
const QUIET_MS = 150;

const login = async ({ emailId }, password = PASSWORD) => {
    const res = await request(app).post("/login").send({ emailId, password }).expect(200);
    return res.headers["set-cookie"][0].split(";")[0];
};

// a real server with realtime attached, and clients that record what they get
const start = async (t, options) => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const io = attachRealtime(server, { graceMs: 200, typingMs: 50, ...options });
    const host = "localhost:" + server.address().port;
    const clients = [];
    t.after(async () => {
        clients.forEach((client) => client.disconnect());
        await io.close();
    });

    const open = (headers) => {
        const socket = ioClient("http://" + host, { extraHeaders: headers, transports: ["websocket"], reconnection: false });
        clients.push(socket);
        socket.received = [];
        socket.onAny((event, data) => socket.received.push({ event, data }));
        return new Promise((resolve, reject) => {
            socket.once("connect", () => resolve(socket));
            socket.once("connect_error", reject);
        });
    };
    const as = async (user) => open({ Cookie: await login(user) });
    return { open, as, host };
};

const events = (socket, name) => socket.received.filter(({ event }) => event === name).map(({ data }) => data);

const waitFor = async (check) => {
    for (const end = Date.now() + 5000; !check(); await sleep(10)) {
        assert.ok(Date.now() < end, "timed out");
    }
};
const got = (socket, name, count = 1) => waitFor(() => events(socket, name).length >= count);

const ask = (socket, userIds) => socket.timeout(3000).emitWithAck("presence", { userIds });
const clear = (...sockets) => sockets.forEach((socket) => (socket.received.length = 0));

const createPair = async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    await connect(al, bo);
    return [al, bo];
};

test("only a valid, adult, unsuspended login from an allowed origin gets in", async (t) => {
    const { open, host } = await start(t);
    const al = await createUser("Al");
    const Cookie = await login(al);
    const refused = (headers, message) => assert.rejects(open(headers), message);

    await refused({}, /Please login/);
    await refused({ Cookie: "token=nonsense" }, /Please login/);
    await refused({ Cookie, Origin: "https://evil.example" });
    await refused({ Cookie, Origin: "null" });
    for (const Origin of [process.env.FRONTEND_URL, "http://" + host]) {
        await open({ Cookie, Origin });
    }
    await open({ Cookie });

    await User.updateOne({ _id: al.id }, { $set: { age: 17 } });
    await refused({ Cookie }, /Please login/);
    await User.updateOne({ _id: al.id }, { $set: { age: 25, suspendedAt: new Date() } });
    await refused({ Cookie }, /Please login/);
});

test("a message reaches both sides' tabs, and reading it only the reader's", async (t) => {
    const { as } = await start(t);
    const [al, bo] = await createPair();
    const cy = await createUser("Cy");
    const [alTab, alOther, boTab, boOther, cyTab] = [await as(al), await as(al), await as(bo), await as(bo), await as(cy)];

    const sent = await al.agent.post("/chat/" + bo.id).send({ text: "Hi" }).expect(201);
    for (const socket of [alTab, alOther, boTab, boOther]) {
        await got(socket, "message");
        assert.deepEqual(events(socket, "message"), [sent.body.data]);
    }

    await bo.agent.post(`/chat/${al.id.toUpperCase()}/read`).send({ upTo: sent.body.data._id }).expect(200);
    await got(boTab, "read");
    await got(boOther, "read");
    assert.deepEqual(events(boTab, "read"), [{ userId: al.id }]);
    await sleep(QUIET_MS);
    assert.deepEqual([...events(alTab, "read"), ...events(alOther, "read")], []);
    assert.deepEqual(cyTab.received, []);
});

test("typing and online status stay between connections", async (t) => {
    const { as } = await start(t);
    const [al, bo] = await createPair();
    const cy = await createUser("Cy");
    const alTab = await as(al);
    const cyTab = await as(cy);
    const boTab = await as(bo);

    await got(alTab, "presence");
    assert.deepEqual(events(alTab, "presence"), [{ userId: bo.id, online: true }]);
    assert.deepEqual(await ask(alTab, [bo.id.toUpperCase(), cy.id, al.id, "nonsense"]), { online: [bo.id] });
    assert.deepEqual(await ask(cyTab, [al.id, bo.id]), { online: [] });

    cyTab.emit("typing", { userId: al.id });
    alTab.emit("typing", { userId: bo.id });
    await got(boTab, "typing");
    assert.deepEqual(events(boTab, "typing"), [{ userId: al.id }]);
    await sleep(QUIET_MS);
    assert.deepEqual(events(alTab, "typing"), []);
    assert.deepEqual(cyTab.received, []);

    // back within the grace period: nobody hears of it
    clear(alTab);
    boTab.disconnect();
    const boAgain = await as(bo);
    await sleep(400);
    assert.deepEqual(events(alTab, "presence"), []);

    boAgain.disconnect();
    await got(alTab, "presence");
    assert.deepEqual(events(alTab, "presence"), [{ userId: bo.id, online: false }]);
    assert.deepEqual(await ask(alTab, [bo.id]), { online: [] });
    assert.deepEqual(cyTab.received, []);
});

test("typing is throttled", async (t) => {
    const { as } = await start(t, { typingMs: 60 * 1000 });
    const [al, bo] = await createPair();
    const alTab = await as(al);
    const boTab = await as(bo);

    alTab.emit("typing", { userId: bo.id });
    alTab.emit("typing", { userId: bo.id });
    await got(boTab, "typing");
    await sleep(QUIET_MS);
    assert.equal(events(boTab, "typing").length, 1);
});

const parting = {
    block: (al, bo) => al.agent.post("/blocks").send({ userId: bo.id }),
    "report with block": (al, bo) => al.agent.post("/reports").send({ userId: bo.id, reason: "spam", block: true }),
    unmatch: (al, bo) => al.agent.delete("/connections/" + bo.id)
};

for (const [name, part] of Object.entries(parting)) {
    test(`after ${name} both see the other go offline, and nothing else passes`, async (t) => {
        const { as } = await start(t);
        const [al, bo] = await createPair();
        const alTab = await as(al);
        const boTab = await as(bo);
        await got(alTab, "presence");
        clear(alTab, boTab);

        const res = await part(al, bo);
        assert.ok(res.status < 300, res.text);
        await got(alTab, "presence");
        await got(boTab, "presence");
        assert.deepEqual(events(alTab, "presence"), [{ userId: bo.id, online: false }]);
        assert.deepEqual(events(boTab, "presence"), [{ userId: al.id, online: false }]);

        clear(alTab, boTab);
        alTab.emit("typing", { userId: bo.id });
        boTab.emit("typing", { userId: al.id });
        assert.deepEqual(await ask(alTab, [bo.id]), { online: [] });
        assert.deepEqual(await ask(boTab, [al.id]), { online: [] });
        await bo.agent.post("/chat/" + al.id).send({ text: "Hi" }).expect(403);
        boTab.disconnect();
        await sleep(400);
        assert.deepEqual(alTab.received, []);
    });
}

test("blocking someone who isn't a connection tells them nothing", async (t) => {
    const { as } = await start(t);
    const al = await createUser("Al");
    const bo = await createUser("Bo");
    const boTab = await as(bo);

    await al.agent.post("/blocks").send({ userId: bo.id }).expect(200);
    await sleep(QUIET_MS);
    assert.deepEqual(boTab.received, []);
});

test("a password change or reset disconnects that user's sockets only", async (t) => {
    const { as, open } = await start(t);
    const [al, bo] = await createPair();
    const oldCookie = await login(al);
    const alTab = await open({ Cookie: oldCookie });
    const boTab = await as(bo);

    const changed = await al.agent.patch("/profile/password")
        .send({ currentPassword: PASSWORD, newPassword: "An0ther!Pass2" }).expect(200);
    await waitFor(() => alTab.disconnected);
    await assert.rejects(open({ Cookie: oldCookie }), /Please login/);
    const again = await open({ Cookie: changed.headers["set-cookie"][0].split(";")[0] });
    assert.ok(boTab.connected);

    const token = createToken();
    await User.updateOne({ _id: al.id }, { $set: { resetTokenHash: hashToken(token), resetTokenExpires: new Date(Date.now() + 60000) } });
    await request(app).post("/password/reset").send({ token, newPassword: "Th1rd!Pass33" }).expect(200);
    await waitFor(() => again.disconnected);
    assert.ok(boTab.connected);
});

test("a suspension made elsewhere disconnects at the next revalidation", async (t) => {
    const { as } = await start(t, { revalidateMs: 100 });
    const [al, bo] = await createPair();
    const alTab = await as(al);
    const boTab = await as(bo);

    await User.updateOne({ _id: al.id }, { $set: { suspendedAt: new Date() } });
    await waitFor(() => alTab.disconnected);
    assert.ok(boTab.connected);
    await got(boTab, "presence");
    assert.deepEqual(events(boTab, "presence").at(-1), { userId: al.id, online: false });
});

test("bad payloads are ignored and repeated questions go unanswered", async (t) => {
    const { as } = await start(t);
    const [al, bo] = await createPair();
    const alTab = await as(al);
    await as(bo);

    for (const event of ["typing", "presence", "message", "nonsense"]) {
        for (const args of [[], [null], ["text"], [5], [[bo.id]], [{ userId: { $ne: null } }], [{ userIds: "all" }], [{ userIds: [null, {}] }]]) {
            alTab.emit(event, ...args);
        }
    }
    alTab.emit("presence", { userIds: [bo.id] });
    alTab.emit("presence", null, () => {});
    // only the first 200 count
    assert.deepEqual(await ask(alTab, [...Array(200).fill("x"), bo.id]), { online: [] });

    const answers = await Promise.allSettled(Array.from({ length: 12 }, () => alTab.timeout(500).emitWithAck("presence", { userIds: [bo.id] })));
    assert.ok(answers.some(({ status }) => status === "rejected"));
    assert.ok(alTab.connected);

    // an oversized packet ends that connection only
    alTab.emit("typing", { userId: "x".repeat(20 * 1000) });
    await waitFor(() => alTab.disconnected);
    await as(al);
});
