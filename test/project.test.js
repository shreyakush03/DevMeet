const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { app, request, useDatabase, createUser, connect } = require("./helpers");
const User = require("../src/models/user");
const Project = require("../src/models/project");

useDatabase();

const add = async (user, title, extra = {}) =>
    (await user.agent.post("/projects").send({ title, description: "About " + title, ...extra }).expect(201)).body.data;
const feed = async (user, query = "") => (await user.agent.get("/feed/projects" + query).expect(200)).body;
const titles = (body) => body.data.map((project) => project.title);
const setPublic = (user, isPublic) => user.agent.patch("/profile/edit").send({ isPublic }).expect(200);

test("the feed has projects of connections and public accounts only", async () => {
    const [al, friend, open, hidden] = [
        await createUser("Al"), await createUser("Friend"), await createUser("Open"), await createUser("Hidden")
    ];
    await connect(al, friend);
    await setPublic(open, true);
    await setPublic(al, true);
    await add(friend, "By friend");
    await add(open, "By open");
    await add(hidden, "By hidden");
    await add(al, "My own");

    const body = await feed(al);
    assert.deepEqual(titles(body), ["By open", "By friend"]);
    assert.deepEqual(body.data.map((p) => p.isConnection), [false, true]);
    assert.deepEqual(Object.keys(body.data[0].owner).sort(), ["_id", "firstName", "lastName", "username"]);
    assert.equal(body.data[0].owner._id, open.id);
    assert.equal("ownerId" in body.data[0], false);

    // the connection works in both directions, and nobody else sees a private account
    assert.deepEqual(titles(await feed(friend)), ["My own", "By open"]);
    assert.deepEqual(titles(await feed(hidden)), ["My own", "By open"]);

    // going private hides the projects again, except from connections
    await setPublic(open, false);
    await setPublic(al, false);
    assert.deepEqual(titles(await feed(hidden)), []);
    assert.deepEqual(titles(await feed(friend)), ["My own"]);
});

test("a public connection's project is listed once", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    await connect(bo, al);
    await setPublic(bo, true);
    await add(bo, "One");
    assert.deepEqual(titles(await feed(al)), ["One"]);
});

test("pending, rejected and ignored requests give no access", async () => {
    const [al, bo, cy] = [await createUser("Al"), await createUser("Bo"), await createUser("Cy")];
    await add(bo, "Private");
    await add(cy, "Private too");
    const sent = await al.agent.post("/request/send/interested/" + bo.id).expect(200);
    await al.agent.post("/request/send/ignored/" + cy.id).expect(200);
    assert.deepEqual(titles(await feed(al)), []);
    await bo.agent.post("/request/review/rejected/" + sent.body.data._id).expect(200);
    assert.deepEqual(titles(await feed(al)), []);
});

test("accounts are private by default, also those from before the setting", async () => {
    const [al, old] = [await createUser("Al"), await createUser("Old")];
    await add(old, "Private");
    assert.equal((await old.agent.get("/profile/view").expect(200)).body.isPublic, false);
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(old.id) }, { $unset: { isPublic: 1 } });
    assert.equal((await old.agent.get("/profile/view").expect(200)).body.isPublic, false);
    assert.deepEqual(titles(await feed(al)), []);
    await old.agent.patch("/profile/edit").send({ isPublic: "sometimes" }).expect(400);
});

test("unverified public accounts and deleted owners are left out", async () => {
    const [al, bo, cy] = [await createUser("Al"), await createUser("Bo"), await createUser("Cy")];
    for (const user of [bo, cy]) {
        await setPublic(user, true);
        await add(user, "Gone");
    }
    await connect(al, cy);
    await User.updateOne({ _id: bo.id }, { emailVerified: false });
    await User.deleteOne({ _id: cy.id });
    assert.deepEqual(await feed(al), { data: [], nextCursor: null });
});

test("the feed is cursor paginated, newest first", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    await setPublic(bo, true);
    for (let i = 1; i <= 12; i++) {
        await Project.create({ ownerId: bo.id, title: String(i), description: "x" });
    }
    const first = await feed(al);
    assert.deepEqual(titles(first), ["12", "11", "10", "9", "8", "7", "6", "5", "4", "3"]);
    const last = await feed(al, "?before=" + first.nextCursor);
    assert.deepEqual(titles(last), ["2", "1"]);
    assert.equal(last.nextCursor, null);
    assert.equal((await feed(al, "?limit=12")).nextCursor, null);
    assert.equal((await feed(al, "?limit=0")).data.length, 1);
    await al.agent.get("/feed/projects?before=nope").expect(400);
});

test("owners can edit and delete their projects, others cannot", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    const project = await add(al, "Mine", { techStack: [" React "], repoUrl: "https://github.com/al/mine", liveUrl: "" });
    assert.deepEqual(project.techStack, ["React"]);
    assert.equal("liveUrl" in project, false);

    await bo.agent.patch("/projects/" + project._id).send({ title: "Stolen" }).expect(404);
    await bo.agent.delete("/projects/" + project._id).expect(404);
    await al.agent.patch("/projects/" + project._id).send({ ownerId: bo.id }).expect(400);

    const edited = await al.agent.patch("/projects/" + project._id).send({ title: "Renamed", repoUrl: "" }).expect(200);
    assert.equal(edited.body.data.title, "Renamed");
    const [mine] = (await al.agent.get("/projects/mine").expect(200)).body.data;
    assert.equal(mine.title, "Renamed");
    assert.equal(mine.description, "About Mine");
    assert.equal("repoUrl" in mine, false);
    assert.deepEqual((await bo.agent.get("/projects/mine").expect(200)).body.data, []);

    await al.agent.delete("/projects/" + project._id).expect(200);
    await al.agent.delete("/projects/" + project._id).expect(404);
    await al.agent.delete("/projects/nope").expect(400);
});

test("invalid projects get 400", async () => {
    const al = await createUser("Al");
    const valid = { title: "T", description: "D" };
    for (const body of [
        undefined, {}, { title: "T" }, { description: "D" }, { ...valid, title: "  " }, { ...valid, title: "x".repeat(81) },
        { ...valid, title: { $ne: 1 } }, { ...valid, description: "x".repeat(1001) }, { ...valid, ownerId: al.id },
        { ...valid, techStack: Array(11).fill("a") }, { ...valid, techStack: ["x".repeat(31)] }, { ...valid, techStack: [" "] },
        { ...valid, repoUrl: "javascript:alert(1)" }, { ...valid, liveUrl: "github.com/al" }, { ...valid, liveUrl: "ftp://example.com" }
    ]) {
        await al.agent.post("/projects").send(body).expect(400);
    }
    assert.equal(await Project.countDocuments(), 0);
});

test("projects need a login", async () => {
    await request(app).get("/feed/projects").expect(401);
    await request(app).get("/projects/mine").expect(401);
    await request(app).post("/projects").send({ title: "T", description: "D" }).expect(401);
    await request(app).patch("/projects/" + "a".repeat(24)).send({ title: "T" }).expect(401);
    await request(app).delete("/projects/" + "a".repeat(24)).expect(401);
});
