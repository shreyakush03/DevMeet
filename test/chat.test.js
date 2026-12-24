const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { useDatabase, createUser, connect } = require("./helpers");

useDatabase();

test("matched users can exchange messages", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    await connect(al, bo);

    const sent = await al.agent.post("/chat/" + bo.id).send({ text: "  hello  " }).expect(201);
    assert.equal(sent.body.data.text, "hello");
    assert.equal(sent.body.data.fromUserId, al.id);
    assert.equal(sent.body.data.toUserId, bo.id);
    await bo.agent.post("/chat/" + al.id).send({ text: "x".repeat(2000) }).expect(201);

    for (const [user, other] of [[al, bo], [bo, al]]) {
        const res = await user.agent.get("/chat/" + other.id).expect(200);
        assert.equal(res.body.data.length, 2);
        assert.equal(res.body.data[0].text, "hello");
        assert.equal(res.body.nextCursor, null);
    }
});

test("chat is forbidden without an accepted request", async () => {
    const [al, bo, cy] = [await createUser("Al"), await createUser("Bo"), await createUser("Cy")];
    const forbidden = async (user, otherId) => {
        await user.agent.post("/chat/" + otherId).send({ text: "hi" }).expect(403);
        await user.agent.get("/chat/" + otherId).expect(403);
    };

    await forbidden(al, bo.id);
    const sent = await al.agent.post("/request/send/interested/" + bo.id).expect(200);
    await forbidden(al, bo.id);
    await bo.agent.post("/request/review/rejected/" + sent.body.data._id).expect(200);
    await forbidden(bo, al.id);
    await connect(al, cy);
    await forbidden(bo, cy.id);
    await forbidden(al, al.id);
});

test("invalid input gets 400", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    await connect(al, bo);

    await al.agent.post("/chat/nope").send({ text: "hi" }).expect(400);
    await al.agent.get("/chat/nope").expect(400);
    await al.agent.get("/chat/aaaaaaaaaaaa").expect(400);
    await al.agent.get("/chat/" + bo.id + "?before=nope").expect(400);
    await al.agent.get("/chat/" + bo.id + "?before=").expect(400);

    for (const body of [undefined, {}, { text: "" }, { text: "   " }, { text: 5 },
        { text: ["hi"] }, { text: "x".repeat(2001) }]) {
        await al.agent.post("/chat/" + bo.id).send(body).expect(400);
    }
});

test("history is cursor paginated, oldest to newest", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    await connect(al, bo);
    const Message = mongoose.model("Message");
    for (let i = 1; i <= 55; i++) {
        const [fromUserId, toUserId] = i % 2 ? [al.id, bo.id] : [bo.id, al.id];
        await Message.create({ fromUserId, toUserId, text: String(i) });
    }

    const page = async (query) => (await al.agent.get("/chat/" + bo.id + query).expect(200)).body;
    const texts = (body) => body.data.map((message) => Number(message.text));
    const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

    const first = await page("");
    assert.deepEqual(texts(first), range(36, 55));
    assert.equal(first.nextCursor, first.data[0]._id);

    const second = await page("?before=" + first.nextCursor);
    assert.deepEqual(texts(second), range(16, 35));

    const last = await page("?before=" + second.nextCursor);
    assert.deepEqual(texts(last), range(1, 15));
    assert.equal(last.nextCursor, null);

    assert.equal((await page("?limit=999")).data.length, 50);
    assert.equal((await page("?limit=0")).data.length, 1);
    assert.equal((await page("?limit=abc")).data.length, 20);
});
