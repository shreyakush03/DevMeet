// set before the app is loaded, so that nothing is taken from a local .env
process.env.JWT_SECRET = "test-secret";
process.env.NODE_ENV = "test";

const { before, after, beforeEach } = require("node:test");
const mongoose = require("mongoose");
const request = require("supertest");
const { MongoMemoryServer } = require("mongodb-memory-server");
const app = require("../src/app");

const PASSWORD = "Str0ng!Pass1";

// each test file gets its own in-memory database, emptied before every test
const useDatabase = () => {
    let server;
    before(async () => {
        server = await MongoMemoryServer.create();
        await mongoose.connect(server.getUri());
        await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
    });
    beforeEach(async () => {
        await Promise.all(Object.values(mongoose.models).map((model) => model.deleteMany({})));
    });
    after(async () => {
        await mongoose.disconnect();
        await server?.stop();
    });
}

// sign up and log in, returning an agent that keeps the cookie
const createUser = async (name) => {
    const agent = request.agent(app);
    const emailId = name.toLowerCase() + "@example.com";
    await agent.post("/signup")
        .send({ firstName: name, lastName: "Test", emailId, password: PASSWORD })
        .expect(200);
    const res = await agent.post("/login").send({ emailId, password: PASSWORD }).expect(200);
    return { agent, id: res.body._id, emailId };
}

const connect = async (sender, receiver) => {
    const sent = await sender.agent.post("/request/send/interested/" + receiver.id).expect(200);
    await receiver.agent.post("/request/review/accepted/" + sent.body.data._id).expect(200);
}

module.exports = { app, request, PASSWORD, useDatabase, createUser, connect }
