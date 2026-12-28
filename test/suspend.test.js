const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const mongoose = require("mongoose");
const { OAuth2Client } = require("google-auth-library");
const { app, request, PASSWORD, useDatabase, uniqueUsername, createUser, connect } = require("./helpers");
const User = require("../src/models/user");
const ConnectionRequest = require("../src/models/connectionRequest");
const Message = require("../src/models/message");
const Project = require("../src/models/project");
const Sprint = require("../src/models/sprint");
const Block = require("../src/models/block");
const Report = require("../src/models/report");
const { reportStore, sprintStore, googleStore, forgotStore, resetStore } = require("../src/middlewares/rateLimit");
const { hashToken } = require("../src/utils/verification");
const { getSprintRecords } = require("../src/utils/sprintRecord");
const { suspendUser, unsuspendUser, listSuspended } = require("../scripts/suspend");

useDatabase();

const SUSPENDED = { message: "This account has been suspended", code: "ACCOUNT_SUSPENDED" };
const NO_ID = "a".repeat(24);
const NEW_PASSWORD = "N3w!Password";
const DAY = 24 * 60 * 60 * 1000;

// by default the "token" is the claims as JSON, so that each request brings its own
test.beforeEach(async (t) => {
    await Promise.all([reportStore, sprintStore, googleStore, forgotStore, resetStore].map((store) => store.resetAll()));
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async ({ idToken }) => {
        const payload = JSON.parse(idToken);
        return { getPayload: () => payload };
    });
    // links are printed instead of mailed
    t.mock.method(console, "log", () => {});
});

// every body any request of these tests got, as one user can read it
const answer = async (pending) => {
    const res = await pending;
    assert.doesNotMatch(res.text, /suspendedAt/);
    return { status: res.status, body: res.body };
};
const get = async (user, url) => {
    const res = await answer(user.agent.get(url));
    assert.equal(res.status, 200, url);
    return res.body;
};
const users = async (...names) => {
    const list = [];
    for (const name of names) {
        list.push(await createUser(name));
    }
    return list;
};
const ids = (list) => list.map((item) => item._id);
const stored = (user) => User.findById(user.id).lean();
const update = (user, change) => User.collection.updateOne({ _id: new mongoose.Types.ObjectId(user.id) }, change);
// the flag alone, so that nothing else differs from before
const flag = (user) => update(user, { $set: { suspendedAt: new Date() } });
const unflag = (user) => update(user, { $unset: { suspendedAt: 1 } });
const project = (owner) => Project.create({ ownerId: owner.id, title: "T", description: "D" });
const sprintBetween = (a, b, extra) => Sprint.create({
    inviterId: a.id, inviteeId: b.id, pairKey: Sprint.getPairKey(a.id, b.id),
    goal: "Goal", durationDays: 3,
    tasks: [{ ownerId: a.id, text: "one" }, { ownerId: b.id, text: "two" }], ...extra
});
const invite = (from, to) => from.agent.post("/sprints").send({
    userId: to.id, goal: "Goal", durationDays: 3,
    tasks: [{ text: "one", assignee: "me" }, { text: "two", assignee: "partner" }]
});
const login = (emailId, password = PASSWORD) => request(app).post("/login").send({ emailId, password });
const signup = (emailId) => request(app).post("/signup").send({
    firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId, password: PASSWORD, age: 25
});
const google = (claims) => request(app).post("/auth/google").send({
    credential: JSON.stringify({ sub: "g-1", email: "al@gmail.com", email_verified: true, given_name: "Al", ...claims })
});
const assertRefused = async (pending, status = 403) => {
    const res = await pending;
    assert.equal(res.status, status);
    assert.deepEqual(res.body, SUSPENDED);
    assert.equal(res.headers["set-cookie"], undefined);
};

const PUBLIC = [
    "get /", "post /signup", "post /login", "post /logout", "get /username/available", "get /verify-email",
    "post /verify-email", "post /verify-email/resend", "post /auth/google",
    "post /password/forgot", "post /password/reset", "get /photos/:userId"
];
// every route of the app, so that a new one is checked without being listed here
const getRoutes = () => app.router.stack
    .flatMap((layer) => layer.route ? [layer] : layer.handle.stack || [])
    .flatMap(({ route }) => route
        ? Object.keys(route.methods).map((method) => ({ method, path: route.path }))
        : []);

test("every route that needs a login answers a suspended user 401 with the reason", async () => {
    const al = await createUser("Al");
    const closed = getRoutes().filter(({ method, path }) => !PUBLIC.includes(method + " " + path));
    assert.ok(closed.some(({ path }) => path === "/profile/view"));
    assert.ok(closed.some(({ path }) => path === "/profile/password"));

    const assertClosed = async () => {
        for (const { method, path } of closed) {
            const res = await answer(al.agent[method](path.replace(/:\w+/g, al.id)));
            assert.deepEqual(res, { status: 401, body: SUSPENDED }, `${method} ${path}`);
        }
    };
    await flag(al);
    await assertClosed();
    // whatever the age, and also with a cookie from before the sessions ended
    await update(al, { $set: { age: 17 } });
    await suspendUser(al.id);
    await assertClosed();
    await request(app).post("/logout").expect(200);

    // the old cookie stays ended after the suspension is lifted
    await unsuspendUser(al.id);
    const res = await al.agent.get("/profile/view").expect(401);
    assert.doesNotMatch(res.text, /suspended/);
});

test("login says so only after the right password, and before asking to verify", async () => {
    const al = await createUser("Al");
    const wrong = await answer(login(al.emailId, "Wr0ng!Password"));
    await update(al, { $set: { emailVerified: false } });
    await suspendUser(al.id);
    await assertRefused(login(al.emailId));
    assert.deepEqual(await answer(login(al.emailId, "Wr0ng!Password")), wrong);

    await unsuspendUser(al.id);
    assert.equal((await login(al.emailId).expect(403)).body.code, "EMAIL_NOT_VERIFIED");
    await update(al, { $set: { emailVerified: true } });
    await answer(login(al.emailId).expect(200));
});

// an account with a password, as linked or taken over by Google
const account = async (extra) => {
    await signup("al@gmail.com").expect(200);
    await User.updateOne({ emailId: "al@gmail.com" }, extra);
};
const whole = () => User.find().lean();

for (const [name, setup] of [
    ["an account that already uses Google", { emailVerified: true, googleId: "g-1" }],
    ["an account it would link", { emailVerified: true }],
    ["an unverified account it would take over", { emailVerified: false }],
    ["an account of another Google id", { emailVerified: true, googleId: "g-2" }],
    ["an account without a username", { emailVerified: true, $unset: { username: 1 } }]
]) {
    test(`Google login refuses ${name} and leaves it as it is`, async () => {
        await account(setup);
        const user = await User.findOne();
        await suspendUser(user.id);
        const before = await whole();
        await assertRefused(google());
        assert.deepEqual(await whole(), before);
    });
}

for (const [name, emailVerified] of [["linking", true], ["taking over", false]]) {
    test(`a suspension that lands while Google is ${name} the account wins`, async (t) => {
        await account({ emailVerified });
        const before = await User.findOne().lean();
        const find = User.find.bind(User);
        // suspended right after the account was looked up
        t.mock.method(User, "find", (...args) => ({
            limit: async (count) => {
                const matches = await find(...args).limit(count);
                await User.collection.updateOne({ _id: before._id }, { $set: { suspendedAt: new Date() } });
                return matches;
            }
        }), { times: 1 });
        await assertRefused(google());
        const { suspendedAt, ...after } = await User.findOne().lean();
        assert.ok(suspendedAt);
        assert.deepEqual(after, before);
    });
}

test("forgot password answers as ever, but creates no link, and an earlier one stops working", async () => {
    const al = await createUser("Al");
    const forgot = () => answer(request(app).post("/password/forgot").send({ emailId: al.emailId }));
    const reset = (token) => answer(request(app).post("/password/reset").send({ token, newPassword: NEW_PASSWORD }));
    const usual = await forgot();
    await update(al, { $unset: { resetTokenHash: 1, resetTokenExpires: 1, resetEmailSentAt: 1 } });
    await suspendUser(al.id);
    const printed = console.log.mock.callCount();
    assert.deepEqual(await forgot(), usual);
    for (const field of ["resetTokenHash", "resetTokenExpires", "resetEmailSentAt"]) {
        assert.equal(field in await stored(al), false, field);
    }
    assert.equal(console.log.mock.callCount(), printed);

    // the script removes the link, and one left behind doesn't work either
    const token = "b".repeat(64);
    const link = { resetTokenHash: hashToken(token), resetTokenExpires: new Date(Date.now() + DAY), resetEmailSentAt: new Date() };
    await unsuspendUser(al.id);
    await update(al, { $set: link });
    await suspendUser(al.id);
    assert.equal("resetTokenHash" in await stored(al), false);
    await update(al, { $set: link });
    const { password } = await stored(al);
    assert.deepEqual(await reset(token), await reset("c".repeat(64)));
    assert.equal((await stored(al)).password, password);
});

test("signing up again can't replace a suspended account, and verifying lifts nothing", async () => {
    await signup("al@example.com").expect(200);
    const user = await User.findOne().lean();
    const al = { id: String(user._id) };
    const token = "d".repeat(64);
    await update(al, { $set: { verifyTokenHash: hashToken(token), verifyTokenExpires: new Date(Date.now() + DAY) } });
    await suspendUser(al.id);

    await request(app).post("/verify-email?token=" + token).expect(200);
    assert.equal((await stored(al)).emailVerified, true);
    assert.ok((await stored(al)).suspendedAt);
    await assertRefused(login("al@example.com"));

    // unverified with an expired link, which would otherwise make way
    await update(al, { $set: { emailVerified: false, verifyTokenExpires: new Date(Date.now() - DAY) } });
    const res = await signup("al@example.com").expect(400);
    assert.match(res.text, /already exists/);
    assert.deepEqual(ids(await User.find().lean()).map(String), [al.id]);
});

test("suspendedAt can't be set by signup or a profile edit, and is never serialized", async () => {
    await request(app).post("/signup").send({
        firstName: "Al", lastName: "Test", username: "al_user", emailId: "al@example.com",
        password: PASSWORD, age: 25, suspendedAt: new Date()
    }).expect(200);
    assert.equal("suspendedAt" in await User.findOne().lean(), false);
    const bo = await createUser("Bo");
    await bo.agent.patch("/profile/edit").send({ suspendedAt: new Date() }).expect(400);
    assert.equal("suspendedAt" in await stored(bo), false);
    await flag(bo);
    assert.equal("suspendedAt" in (await User.findById(bo.id)).toJSON(), false);
});

const LISTS = [
    "/feed", "/feed/projects", "/user/connection", "/user/requests/received",
    "/chat/unread", "/notifications", "/sprints"
];
const SPRINT_ROUTES = [
    ["get", ""], ["post", "/accept"], ["post", "/decline"], ["post", "/seen"], ["post", "/cancel"],
    ["post", "/leave"], ["patch", "/tasks/" + NO_ID, { done: true }], ["post", "/check-ins", { text: "hi" }], ["post", "/ship"],
    ["post", "/tasks", { text: "hi" }], ["delete", "/tasks/" + NO_ID], ["post", "/extension", { days: 1 }],
    ["post", "/extension/accept"], ["post", "/extension/decline"], ["delete", "/extension"], ["post", "/kudos", { tags: ["helpful"] }]
];

// everything `me` can learn about the other ones, without the changes succeeding
const view = async (me, others, requestIds, sprints) => {
    const result = {};
    for (const url of LISTS) {
        result[url] = await get(me, url);
    }
    for (const [name, other] of Object.entries(others)) {
        result[name] = [
            await answer(me.agent.post("/request/send/interested/" + other.id)),
            await answer(me.agent.post("/request/send/ignored/" + other.id)),
            await answer(me.agent.get("/chat/" + other.id)),
            await answer(me.agent.post("/chat/" + other.id).send({ text: "hi" })),
            await answer(me.agent.post(`/chat/${other.id}/read`).send({ upTo: NO_ID })),
            await answer(invite(me, other))
        ];
    }
    for (const id of requestIds) {
        for (const status of ["accepted", "rejected"]) {
            result[`${status} ${id}`] = await answer(me.agent.post(`/request/review/${status}/${id}`));
        }
    }
    for (const sprint of sprints) {
        for (const [method, suffix, body = {}] of SPRINT_ROUTES) {
            result[`${method} ${sprint.id}${suffix}`] = await answer(me.agent[method](`/sprints/${sprint.id}${suffix}`).send(body));
        }
    }
    return result;
};

test("a suspended user is hidden everywhere exactly like a minor", async () => {
    const [me, friend, sender, stranger] = await users("Me", "Friend", "Sender", "Stranger");
    await connect(me, friend);
    await friend.agent.post("/chat/" + me.id).send({ text: "hi" }).expect(201);
    const sent = await sender.agent.post("/request/send/interested/" + me.id).expect(200);
    for (const owner of [friend, sender, stranger]) {
        await project(owner);
    }
    await User.updateMany({}, { isPublic: true });
    const sprints = [
        await sprintBetween(friend, me),
        await sprintBetween(me, friend, { status: "declined", unseenAnswerAt: new Date() }),
        await sprintBetween(me, friend, { status: "shipped" })
    ];
    const others = { friend, sender, stranger };
    const requestIds = [sent.body.data._id];

    const lists = async () => Object.fromEntries(await Promise.all(LISTS.map(async (url) => [url, await get(me, url)])));
    const before = await lists();
    assert.deepEqual(ids(before["/feed"].data), [stranger.id]);
    assert.equal(before["/feed/projects"].data.length, 3);
    assert.equal(before["/notifications"].total, 4);
    assert.equal(before["/sprints"].data.length, 3);

    for (const other of Object.values(others)) {
        await update(other, { $set: { age: 17 } });
    }
    const asMinors = await view(me, others, requestIds, sprints);
    for (const other of Object.values(others)) {
        await update(other, { $set: { age: 25 } });
        await flag(other);
    }
    const asSuspended = await view(me, others, requestIds, sprints);
    assert.deepEqual(asSuspended, asMinors);

    // and like nobody at all
    const nobody = await view(me, { friend: { id: NO_ID } }, [NO_ID], [{ id: NO_ID }]);
    assert.deepEqual(asSuspended.friend, nobody.friend);
    assert.deepEqual(asSuspended[`accepted ${requestIds[0]}`], nobody[`accepted ${NO_ID}`]);
    for (const [method, suffix] of SPRINT_ROUTES) {
        assert.deepEqual(asSuspended[`${method} ${sprints[0].id}${suffix}`], nobody[`${method} ${NO_ID}${suffix}`]);
    }
    assert.equal(asSuspended["/notifications"].total, 0);
    assert.equal(asSuspended["/chat/unread"].total, 0);
    for (const url of ["/feed", "/feed/projects", "/user/connection", "/user/requests/received", "/sprints"]) {
        assert.deepEqual(asSuspended[url].data, [], url);
    }
    // nothing was changed or deleted
    assert.equal(await ConnectionRequest.countDocuments(), 2);
    assert.equal(await Message.countDocuments(), 1);
    assert.equal((await Sprint.findById(sprints[0].id)).status, "invited");

    for (const other of Object.values(others)) {
        await unflag(other);
    }
    assert.deepEqual(await lists(), before);
});

test("undo brings everything back", async () => {
    const [me, friend, sender] = await users("Me", "Friend", "Sender");
    await connect(me, friend);
    await friend.agent.post("/chat/" + me.id).send({ text: "hi" }).expect(201);
    await sender.agent.post("/request/send/interested/" + me.id).expect(200);
    await project(friend);
    await sprintBetween(me, friend, { status: "shipped" });
    const lists = async () => Object.fromEntries(await Promise.all(LISTS.map(async (url) => [url, await get(me, url)])));
    const before = await lists();

    await suspendUser("friend_user");
    await suspendUser("sender_user");
    assert.equal((await lists())["/notifications"].total, 0);
    await unsuspendUser("friend_user");
    await unsuspendUser("sender_user");

    assert.deepEqual(await lists(), before);
    assert.equal((await get(me, "/chat/" + friend.id)).data.length, 1);
    await me.agent.post("/chat/" + friend.id).send({ text: "back" }).expect(201);
    await login(friend.emailId).expect(200);
});

test("blocks still list a suspended user, who can still be reported", async () => {
    const [me, bo] = await users("Me", "Bo");
    await me.agent.post("/blocks").send({ userId: bo.id }).expect(200);
    await suspendUser(bo.id);
    assert.deepEqual(ids((await get(me, "/blocks")).data), [bo.id]);
    await me.agent.post("/reports").send({ userId: bo.id, reason: "spam" }).expect(201);
    await me.agent.delete("/blocks/" + bo.id).expect(200);
    await me.agent.post("/blocks").send({ userId: bo.id }).expect(200);
    assert.equal(await Block.countDocuments(), 1);
});

test("suspending cancels open sprints with everyone and closes the reports against them", async () => {
    const [bad, bo, cy, dee] = await users("Bad", "Bo", "Cy", "Dee");
    const invited = await sprintBetween(bo, bad, { unseenAnswerAt: new Date() });
    const active = await sprintBetween(bad, cy, { status: "active", endsAt: new Date(Date.now() + DAY) });
    const overdue = await sprintBetween(dee, bad, { status: "active", endsAt: new Date(Date.now() - 3 * DAY) });
    const shipped = await sprintBetween(bad, bo, { status: "shipped" });
    const others = await sprintBetween(bo, cy);
    const file = (reporter, reported) => Report.create({ reporterId: reporter.id, reportedId: reported.id, reason: "spam" });
    await file(bo, bad);
    await file(cy, bad);
    const kept = await file(bad, bo);

    assert.deepEqual(await suspendUser(bad.id), { account: `bad_user ${bad.id}`, closedReports: 2 });
    const status = async (sprint) => (await Sprint.findById(sprint.id)).status;
    assert.deepEqual(
        await Promise.all([invited, active, overdue, shipped, others].map(status)),
        ["cancelled", "cancelled", "expired", "shipped", "invited"]
    );
    assert.equal("unseenAnswerAt" in await Sprint.findById(invited.id).lean(), false);
    const records = await getSprintRecords([bo.id, cy.id]);
    assert.deepEqual(records.get(bo.id), { shipped: 1, total: 1, partners: 1, kudos: [] });
    assert.deepEqual(records.get(cy.id), { shipped: 0, total: 0, partners: 0, kudos: [] });
    assert.deepEqual((await Report.find({ status: "open" })).map((r) => r.id), [kept.id]);

    // again: the date stays, and what appeared meanwhile is cleaned up
    const { suspendedAt, sessionVersion } = await stored(bad);
    const late = await sprintBetween(bad, dee);
    await file(dee, bad);
    assert.equal((await suspendUser("bad_user")).closedReports, 1);
    assert.deepEqual((await stored(bad)).suspendedAt, suspendedAt);
    assert.equal((await stored(bad)).sessionVersion, sessionVersion + 1);
    assert.equal(await status(late), "cancelled");

    await unsuspendUser(bad.id);
    assert.equal("suspendedAt" in await stored(bad), false);
    assert.equal(await status(active), "cancelled");
    assert.equal(await Report.countDocuments({ status: "closed" }), 3);
});

test("accounts are found by username or id, and listed without email addresses", async () => {
    const [al, bo] = await users("Al", "Bo");
    assert.deepEqual(await listSuspended(), []);
    assert.ok(await suspendUser("@AL_User"));
    assert.ok(await suspendUser(bo.id.toUpperCase()));
    const [first, second] = await listSuspended();
    assert.equal(first, `al_user ${al.id} ${(await stored(al)).suspendedAt.toISOString()}`);
    assert.ok(second.startsWith(`bo_user ${bo.id} `));
    for (const value of ["nobody", "@nobody", NO_ID, "al@example.com"]) {
        assert.equal(await suspendUser(value), null, value);
        assert.equal(await unsuspendUser(value), null, value);
    }

    // 24 hex digits mean the id, even when someone has them as a name
    await update(al, { $set: { username: bo.id } });
    assert.equal((await unsuspendUser(bo.id)).account, `bo_user ${bo.id}`);
    // and control characters don't reach the terminal
    await update(al, { $set: { username: "a\u001b[2J\r\nb" } });
    assert.ok((await listSuspended())[0].startsWith(`a [2J b ${al.id} `));
});

// from an empty directory and with the variables set, so that no .env file is used
const runScript = async (t, script, ...args) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "devtinder-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const { host, port, name } = mongoose.connection;
    const child = spawn(process.execPath, [path.join(__dirname, "..", "scripts", script), ...args], {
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

test("the script runs from the command line", { timeout: 90000 }, async (t) => {
    const [me, bo] = await users("Me", "Bo");
    await me.agent.post("/reports").send({ userId: bo.id, reason: "spam" }).expect(201);
    assert.match((await runScript(t, "reports.js")).output, /npm run suspend -- <username or user id>/);
    const run = (...args) => runScript(t, "suspend.js", ...args);

    for (const args of [
        [], ["--undo"], ["--list", "x"], ["bo_user", "x"], ["--undo", "bo_user", "x"], ["--remove"],
        ["--remove", "bo_user"], ["bo_user", "--undo"], [""], ["@"], ["--undo", "--list"]
    ]) {
        const res = await run(...args);
        assert.equal(res.code, 1, args.join(" "));
        assert.match(res.output, /^Usage: npm run suspend/, args.join(" "));
    }
    assert.equal("suspendedAt" in await stored(bo), false);
    const unknown = await run("nobody");
    assert.equal(unknown.code, 1);
    assert.match(unknown.output, /No account/);
    assert.match((await run("--list")).output, /No suspended accounts/);

    const suspended = await run("@Bo_User");
    assert.equal(suspended.code, 0, suspended.output);
    assert.match(suspended.output, new RegExp(`Suspended: bo_user ${bo.id}\\s+Open reports closed: 1`));
    const listed = await run("--list");
    assert.match(listed.output, new RegExp(`bo_user ${bo.id} \\d{4}-`));
    const undone = await run("--undo", bo.id);
    assert.equal(undone.code, 0, undone.output);
    assert.equal("suspendedAt" in await stored(bo), false);
    assert.doesNotMatch(suspended.output + listed.output + undone.output, /mongodb|@/);
});
