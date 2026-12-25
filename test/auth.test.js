const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { app, request, PASSWORD, useDatabase, uniqueUsername, createUser, verifyUser } = require("./helpers");
const User = require("../src/models/user");

useDatabase();

const signup = (body) => request(app).post("/signup")
    .send({ firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId: "al@example.com", password: PASSWORD, age: 25, ...body });

test("signup stores a hash, and duplicate emails are rejected", async () => {
    await signup().expect(200);
    const user = await User.findOne({ emailId: "al@example.com" });
    assert.notEqual(user.password, PASSWORD);

    const res = await signup({ emailId: "AL@example.com" }).expect(400);
    assert.match(res.text, /already exists/);
    assert.equal(await User.countDocuments(), 1);
});

test("concurrent duplicate signups get the friendly 400", async () => {
    const results = await Promise.all([signup(), signup()]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    assert.match(results.find((r) => r.status === 400).text, /already exists/);
});

test("the password is not echoed in the validation error", async () => {
    await assert.rejects(
        User.create({ firstName: "Al", emailId: "al@example.com", password: "weakpw" }),
        (err) => !err.message.includes("weakpw")
    );
});

test("login sets the cookie and does not return the password", async () => {
    await signup().expect(200);
    await verifyUser("al@example.com");
    const res = await request(app).post("/login")
        .send({ emailId: "  AL@Example.com ", password: PASSWORD }).expect(200);
    assert.equal(res.body.emailId, "al@example.com");
    assert.equal("password" in res.body, false);

    const cookie = res.headers["set-cookie"][0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Max-Age=604800/);
    assert.match(cookie, /SameSite=Lax/);
    assert.doesNotMatch(cookie, /Secure/);

    const token = cookie.match(/token=([^;]+)/)[1];
    const { iat, exp } = jwt.verify(token, process.env.JWT_SECRET);
    assert.equal(exp - iat, 7 * 24 * 60 * 60);
});

test("production cookies are Secure and SameSite=None, on login and logout", async (t) => {
    await signup().expect(200);
    await verifyUser("al@example.com");
    process.env.NODE_ENV = "production";
    t.after(() => { process.env.NODE_ENV = "test"; });

    const login = await request(app).post("/login")
        .send({ emailId: "al@example.com", password: PASSWORD }).expect(200);
    const logout = await request(app).post("/logout").expect(200);

    for (const res of [login, logout]) {
        const cookie = res.headers["set-cookie"][0];
        assert.match(cookie, /HttpOnly/);
        assert.match(cookie, /Secure/);
        assert.match(cookie, /SameSite=None/);
    }
    assert.match(logout.headers["set-cookie"][0], /token=;.*Expires=Thu, 01 Jan 1970/);
});

test("bad credentials and query objects get the same generic 404", async () => {
    await signup().expect(200);
    await verifyUser("al@example.com");
    const bodies = [
        { emailId: "nobody@example.com", password: PASSWORD },
        { emailId: "al@example.com", password: "Wr0ng!Pass1" },
        { emailId: { $ne: null }, password: PASSWORD },
        { emailId: "al@example.com", password: { $ne: null } },
        undefined,
    ];
    for (const body of bodies) {
        const res = await request(app).post("/login").send(body).expect(404);
        assert.equal(res.text, "Error : Invalid credentials");
        assert.equal(res.headers["set-cookie"], undefined);
    }
});

test("protected routes answer 401 without a valid session", async () => {
    const get = (token) => {
        const req = request(app).get("/profile/view");
        return token ? req.set("Cookie", "token=" + token) : req;
    };
    const id = new mongoose.Types.ObjectId();

    await get().expect(401);
    await get("garbage").expect(401);
    await get(jwt.sign({ _id: id }, "other-secret")).expect(401);
    await get(jwt.sign({ _id: id }, process.env.JWT_SECRET, { expiresIn: -10 })).expect(401);
    await request(app).get("/chat/" + id).expect(401);

    const al = await createUser("Al");
    await User.deleteOne({ _id: al.id });
    await al.agent.get("/profile/view").expect(401);
});
