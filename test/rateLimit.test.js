const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { app, request, PASSWORD, useDatabase, verifyUser } = require("./helpers");
const User = require("../src/models/user");
const { signupStore } = require("../src/middlewares/rateLimit");

useDatabase();

const MESSAGE = "ERROR : Too many accounts created. Please try again later";
let fetchMock;

test.beforeEach(async (t) => {
    await signupStore.resetAll();
    process.env.SIGNUP_LIMIT = "";
    // the default of 5 applies in production
    process.env.NODE_ENV = "production";
    process.env.RESEND_API_KEY = "re_test";
    fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "1" }));
});

test.afterEach(() => {
    process.env.SIGNUP_LIMIT = "1000";
    process.env.NODE_ENV = "test";
    process.env.RESEND_API_KEY = "";
});

const body = (n, extra) => ({ firstName: "Al", lastName: "Test", username: `al${n}`, emailId: `al${n}@example.com`, password: PASSWORD, age: 25, ...extra });
const signup = (n, extra, target = app) => request(target).post("/signup").send(body(n, extra));
const statuses = async (count, run) => {
    const result = [];
    for (let n = 0; n < count; n++) {
        result.push((await run(n)).status);
    }
    return result;
};

test("the sixth signup gets a 429, creates no user and sends no email", async () => {
    assert.deepEqual(await statuses(5, (n) => signup(n)), [200, 200, 200, 200, 200]);

    const res = await signup(5).set("Origin", "http://localhost:5173").expect(429);
    assert.equal(res.text, MESSAGE);
    assert.match(res.headers["content-type"], /^text\/plain/);
    assert.equal(res.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.ok(res.headers.ratelimit);
    assert.ok(res.headers["ratelimit-policy"]);
    assert.equal(await User.countDocuments(), 5);
    assert.equal(fetchMock.mock.callCount(), 5);

    // being limited does not extend the limit to other routes
    await verifyUser("al0@example.com");
    await request(app).post("/login").send({ emailId: "al0@example.com", password: PASSWORD }).expect(200);
});

test("outside production the default is 100", async () => {
    process.env.NODE_ENV = "development";
    const res = await signup(0).expect(200);
    assert.match(res.headers["ratelimit-policy"], /q=100;/);

    await signupStore.resetAll();
    process.env.SIGNUP_LIMIT = "2";
    assert.deepEqual(await statuses(3, (n) => signup(n + 1)), [200, 200, 429]);
});

test("failed signups do not count", async () => {
    await signup(0).expect(200);
    assert.deepEqual(await statuses(4, () => signup(1, { password: "weak" })), [400, 400, 400, 400]);
    assert.deepEqual(await statuses(4, () => signup(0)), [400, 400, 400, 400]);
    assert.deepEqual(await statuses(5, (n) => signup(n + 1)), [200, 200, 200, 200, 429]);
});

test("concurrent signups cannot exceed the limit", async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, n) => signup(n)));
    const codes = results.map((res) => res.status).sort();
    assert.deepEqual(codes, [...Array(5).fill(200), ...Array(7).fill(429)]);
    assert.equal(await User.countDocuments(), 5);
});

test("SIGNUP_LIMIT overrides the default, and invalid values are ignored", async () => {
    process.env.SIGNUP_LIMIT = "1";
    assert.deepEqual(await statuses(2, (n) => signup(n)), [200, 429]);

    for (const value of ["0", "-1", "2.5", "lots"]) {
        await signupStore.resetAll();
        await User.deleteMany({});
        process.env.SIGNUP_LIMIT = value;
        assert.deepEqual(await statuses(6, (n) => signup(n)), [200, 200, 200, 200, 200, 429]);
    }
});

test("disconnecting before the response does not give the slot back", async (t) => {
    process.env.SIGNUP_LIMIT = "1";
    let entered, release;
    const started = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const exists = t.mock.method(User, "exists", async () => {
        entered();
        await gate;
        return null;
    });

    const server = app.listen(0);
    t.after(() => server.close());
    const req = http.request({
        host: "127.0.0.1", port: server.address().port, method: "POST", path: "/signup",
        headers: { "Content-Type": "application/json" }
    });
    req.on("error", () => {});
    req.end(JSON.stringify(body(0)));
    await started;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    while (await User.countDocuments() === 0) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }

    exists.mock.restore();
    await signup(1).expect(429);
});

test("X-Forwarded-For does not bypass the limit without TRUST_PROXY", async (t) => {
    t.mock.method(console, "error", () => {}); // the library points out the unexpected header
    const codes = await statuses(6, (n) => signup(n).set("X-Forwarded-For", `10.0.0.${n}`));
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
});

test("with TRUST_PROXY=1 each client has its own limit", async (t) => {
    process.env.TRUST_PROXY = "1";
    delete require.cache[require.resolve("../src/app")];
    const proxied = require("../src/app");
    t.after(() => { process.env.TRUST_PROXY = ""; });

    const from = (n, ip) => signup(n, {}, proxied).set("X-Forwarded-For", ip);
    assert.deepEqual(await statuses(6, (n) => from(n, `10.0.0.${n}`)), Array(6).fill(200));

    // only the address added by the proxy counts, not what the client put before it
    await signupStore.resetAll();
    const codes = await statuses(6, (n) => from(n + 10, `1.1.1.${n}, 10.0.0.99`));
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
});
