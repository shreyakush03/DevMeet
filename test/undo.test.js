const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { useDatabase, createUser, connect } = require("./helpers");
const ConnectionRequest = require("../src/models/connectionRequest");

useDatabase();

const swipe = (from, status, to) => from.agent.post(`/request/send/${status}/${to.id}`).expect(200);
const undo = (user, userId) => user.agent.post("/request/undo").send({ userId });
const inFeed = async (user, other) => {
    const res = await user.agent.get("/feed").expect(200);
    return res.body.data.some(({ _id }) => _id === other.id);
};
const assertRefused = async (user, other) => {
    const res = await undo(user, other.id).expect(404);
    assert.deepEqual(res.body, { message: "Nothing to undo" });
};

for (const status of ["ignored", "interested"]) {
    test(`undoing "${status}" brings the person back to the feed, once`, async () => {
        const al = await createUser("Al");
        const bo = await createUser("Bo");
        await swipe(al, status, bo);
        assert.equal(await inFeed(al, bo), false);

        await undo(al, bo.id).expect(200);
        assert.equal(await inFeed(al, bo), true);
        await assertRefused(al, bo);
        await swipe(al, "interested", bo);
    });
}

test("answered requests and connections stay", async () => {
    const al = await createUser("Al");
    const bo = await createUser("Bo");
    const cy = await createUser("Cy");
    await connect(al, bo);
    const sent = await swipe(al, "interested", cy);
    await cy.agent.post("/request/review/rejected/" + sent.body.data._id).expect(200);

    await assertRefused(al, bo);
    await assertRefused(al, cy);
    assert.equal(await ConnectionRequest.countDocuments(), 2);
});

test("nobody can undo another person's swipe", async () => {
    const al = await createUser("Al");
    const bo = await createUser("Bo");
    await swipe(al, "interested", bo);

    await assertRefused(bo, al);
    assert.equal(await ConnectionRequest.countDocuments(), 1);
});

test("a swipe older than 5 minutes stays", async () => {
    const al = await createUser("Al");
    const bo = await createUser("Bo");
    await swipe(al, "ignored", bo);
    await ConnectionRequest.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 5 * 60 * 1000 - 1000) } });

    await assertRefused(al, bo);
    assert.equal(await ConnectionRequest.countDocuments(), 1);
});

test("undo needs a valid userId", async () => {
    const al = await createUser("Al");
    for (const userId of [undefined, "", "nonsense", { $ne: null }, [String(new mongoose.Types.ObjectId())]]) {
        const res = await undo(al, userId).expect(400);
        assert.deepEqual(res.body, { message: "Invalid userId" });
    }
});
