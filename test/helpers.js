// set before the app is loaded, so that nothing is taken from a local .env
process.env.JWT_SECRET = "test-secret";
process.env.NODE_ENV = "test";
// empty, so that a key in a local .env can never send real mail
process.env.RESEND_API_KEY = "";
process.env.EMAIL_FROM = "";
process.env.FRONTEND_URL = "http://localhost:5173";
process.env.APP_URL = "";
process.env.PORT = "";
// high, because the other tests create many users from one address
process.env.SIGNUP_LIMIT = "1000";
// on, so that the verification tests run. The tests for "off" change it themselves
process.env.REQUIRE_EMAIL_VERIFICATION = "true";
process.env.TRUST_PROXY = "";
// fake, so that a client id in a local .env is never used
process.env.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com";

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
        // every test file starts one at the same time, which can take longer than the default 10s
        server = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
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

// mark a signed up user as verified, without going through the email link
const verifyUser = (emailId) => mongoose.model("User").updateOne(
    { emailId },
    { $set: { emailVerified: true }, $unset: { verifyTokenHash: 1, verifyTokenExpires: 1, verifyEmailSentAt: 1 } }
);

let usernames = 0;
// a username that no other signup of this test file has
const uniqueUsername = () => "user" + ++usernames;

// sign up, verify and log in, returning an agent that keeps the cookie
const createUser = async (name) => {
    const agent = request.agent(app);
    const emailId = name.toLowerCase() + "@example.com";
    await agent.post("/signup")
        .send({ firstName: name, lastName: "Test", username: name.toLowerCase() + "_user", emailId, password: PASSWORD, age: 25 })
        .expect(200);
    await verifyUser(emailId);
    const res = await agent.post("/login").send({ emailId, password: PASSWORD }).expect(200);
    return { agent, id: res.body._id, emailId };
}

const connect = async (sender, receiver) => {
    const sent = await sender.agent.post("/request/send/interested/" + receiver.id).expect(200);
    await receiver.agent.post("/request/review/accepted/" + sent.body.data._id).expect(200);
}

module.exports = { app, request, PASSWORD, useDatabase, uniqueUsername, createUser, verifyUser, connect }
