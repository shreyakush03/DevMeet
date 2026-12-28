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
const { seed, cleanSeed, getRefusalReason, DUMMY_USERS, PASSWORD } = require("../scripts/seed");

useDatabase();

const MODELS = [User, ConnectionRequest, Message, Project, Sprint];
const snapshot = () => Promise.all(MODELS.map((model) => model.find().sort({ _id: 1 }).lean()));
const counts = () => Promise.all(MODELS.map((model) => model.countDocuments()));

const sprintBetween = (a, b) => Sprint.create({
    inviterId: a, inviteeId: b, pairKey: Sprint.getPairKey(a, b), goal: "Goal", durationDays: 3,
    tasks: [{ ownerId: a, text: "one" }, { ownerId: b, text: "two" }]
});

const loginAs = async (name) => {
    const agent = request.agent(app);
    const res = await agent.post("/login").send({ emailId: name + "@devmeet.test", password: PASSWORD }).expect(200);
    return { agent, id: res.body._id };
};

test("seeding gives working logins with a match, a chat and pending requests", async () => {
    const logins = await seed();
    assert.equal(logins.length, 12);
    assert.deepEqual(await counts(), [12, 4, 4, 6, 3]);
    for (const user of await User.find().lean()) {
        assert.equal(user.emailVerified, true);
        assert.equal(user.emailKey, user.emailId);
        assert.match(user.emailId, /@devmeet\.test$/);
        assert.equal("photoUrl" in user, false);
        assert.ok(user.age >= 18 && user.age <= 100, user.username);
        assert.ok(user.username && user.age && user.gender && user.about && user.skills.length);
    }
    assert.deepEqual([...new Set(DUMMY_USERS.map((u) => u.gender))].sort(), ["female", "male", "others"]);

    const asha = await loginAs("asha");
    const ravi = await loginAs("ravi");
    const received = await asha.agent.get("/user/requests/received").expect(200);
    assert.equal(received.body.data.length, 3);
    const matches = await asha.agent.get("/user/connection").expect(200);
    assert.deepEqual(matches.body.data.map((u) => u._id), [ravi.id]);
    const chat = await ravi.agent.get("/chat/" + asha.id).expect(200);
    assert.equal(chat.body.data.length, 4);
    assert.equal(chat.body.data[0].fromUserId, ravi.id);
    const projects = await asha.agent.get("/feed/projects").expect(200);
    assert.deepEqual(projects.body.data.map((p) => p.owner.username), ["zoya", "sam", "kabir", "ravi"]);

    const sprints = (await asha.agent.get("/sprints").expect(200)).body.data;
    assert.deepEqual(sprints.map((s) => s.status), ["active", "shipped"]);
    assert.ok(sprints[0].tasks.some((t) => t.done) && sprints[0].tasks.some((t) => !t.done));
    assert.equal(sprints[0].checkIns.length, 1);
    assert.deepEqual(matches.body.data[0].sprintRecord, { shipped: 1, total: 1, partners: 1, kudos: [] });
    const zoya = await loginAs("zoya");
    assert.deepEqual((await zoya.agent.get("/profile/view").expect(200)).body.sprintRecord, {
        shipped: 1, total: 1, partners: 1, kudos: [{ tag: "communicator", count: 1 }, { tag: "creative", count: 1 }]
    });
    assert.deepEqual(sprints[0].extension && [sprints[0].extension.days, sprints[0].extension.status, sprints[0].extension.isMine], [3, "pending", false]);
    assert.deepEqual([sprints[1].kudosGiven, sprints[1].kudosReceived], [[], ["reliable", "cleanCode"]]);
});

test("seeding again adds nothing, and cleaning leaves real accounts alone", async () => {
    // a real user who already has a dummy's username, with data of their own
    const real = await createUser("Real");
    const other = await createUser("Other");
    await User.updateOne({ _id: real.id }, { username: "asha" });
    await connect(real, other);
    await real.agent.post("/chat/" + other.id).send({ text: "keep me" }).expect(201);
    await real.agent.post("/projects").send({ title: "Keep", description: "me" }).expect(201);
    await sprintBetween(real.id, other.id);
    const realData = await snapshot();
    const assertRealKept = async () => {
        const now = await snapshot();
        realData.forEach((docs, i) => {
            const ids = docs.map((doc) => String(doc._id));
            assert.deepEqual(now[i].filter((doc) => ids.includes(String(doc._id))), docs);
        });
    };

    const logins = await seed();
    assert.equal(logins[0].username, "asha_dev");
    await assertRealKept();

    // what was done with the dummies stays as it is
    const asha = await loginAs("asha");
    const pending = (await asha.agent.get("/user/requests/received").expect(200)).body.data;
    await asha.agent.post("/request/review/accepted/" + pending[0]._id).expect(200);
    const seeded = await snapshot();
    assert.deepEqual(await seed(), logins);
    assert.deepEqual(await snapshot(), seeded);

    // requests and messages between a real user and a dummy go with the dummy
    await real.agent.post("/request/send/interested/" + asha.id).expect(200);
    await Message.create({ fromUserId: asha.id, toUserId: real.id, text: "bye" });
    await sprintBetween(real.id, asha.id);

    assert.equal(await cleanSeed(), 12);
    assert.deepEqual(await snapshot(), realData);
    assert.equal(await cleanSeed(), 0);
    assert.deepEqual(await snapshot(), realData);
});

test("only a database on this machine is accepted", () => {
    const reason = (uri, NODE_ENV) => getRefusalReason({ DB_CONNECTION_STRING: uri, NODE_ENV });
    for (const uri of [
        "mongodb://localhost/devTinder", "mongodb://127.0.0.1:27017/devTinder", "mongodb://[::1]:27017",
        "mongodb://user:secret@LOCALHOST:27017/db?authSource=admin", "mongodb://localhost:27017,127.0.0.1:27018/db"
    ]) {
        assert.equal(reason(uri), null, uri);
    }
    for (const uri of [
        undefined, "", "localhost:27017", "mongodb+srv://localhost/db", "mongodb://db.example.com/db",
        "mongodb://localhost.example.com/db", "mongodb://localhost:27017@db.example.com/db",
        "mongodb://localhost,db.example.com/db", "mongodb://a@localhost@db.example.com",
        "mongodb://db.example.com/?x=@localhost", "mongodb://10.0.0.5:27017/localhost"
    ]) {
        assert.ok(reason(uri), String(uri));
    }
    assert.match(reason("mongodb://localhost/db", "production"), /production/);
});

// from an empty directory and with every variable set, so that no .env file is used
const run = async (t, env, ...args) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "devtinder-"));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const child = spawn(process.execPath, [path.join(__dirname, "..", "scripts", "seed.js"), ...args], {
        cwd,
        env: { ...process.env, NODE_ENV: "development", ...env }
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (data) => { output += data; });
    }
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { code, output };
};

const localUri = () => `mongodb://${mongoose.connection.host}:${mongoose.connection.port}/${mongoose.connection.name}`;

const REFUSED = {
    "in production": () => ({ NODE_ENV: "production", DB_CONNECTION_STRING: localUri() }),
    "for a remote host": () => ({ DB_CONNECTION_STRING: "mongodb://user:s3cret@db.invalid:27017/devTinder" }),
    "for an SRV address": () => ({ DB_CONNECTION_STRING: "mongodb+srv://user:s3cret@cluster.invalid/devTinder" }),
    "without a connection string": () => ({ DB_CONNECTION_STRING: "" })
};

for (const [name, env] of Object.entries(REFUSED)) {
    test(`the script refuses to run ${name}`, { timeout: 60000 }, async (t) => {
        await createUser("Real");
        const before = await snapshot();
        for (const args of [[], ["--clean"]]) {
            const { code, output } = await run(t, env(), ...args);
            assert.equal(code, 1);
            assert.match(output, /Refusing to run/);
            assert.doesNotMatch(output, /mongodb|s3cret|invalid/);
        }
        assert.deepEqual(await snapshot(), before);
    });
}

test("the script seeds and cleans, printing the logins and never the URI", { timeout: 60000 }, async (t) => {
    const env = { DB_CONNECTION_STRING: localUri() };
    const seeded = await run(t, env);
    assert.equal(seeded.code, 0, seeded.output);
    assert.match(seeded.output, /password Dummy@1234/);
    assert.match(seeded.output, /asha@devmeet\.test {2}\(asha\)/);
    assert.deepEqual(await counts(), [12, 4, 4, 6, 3]);

    const cleaned = await run(t, env, "--clean");
    assert.equal(cleaned.code, 0, cleaned.output);
    assert.match(cleaned.output, /Removed 12 dummy users/);
    assert.deepEqual(await counts(), [0, 0, 0, 0, 0]);
    assert.doesNotMatch(seeded.output + cleaned.output, /mongodb/);
});
