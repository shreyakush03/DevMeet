const test = require("node:test");
const assert = require("node:assert/strict");
const { app, request, PASSWORD, useDatabase, uniqueUsername } = require("./helpers");
const User = require("../src/models/user");
const { sendVerificationEmail } = require("../src/utils/email");

useDatabase();

const API_KEY = "re_test_secret123";
const TOKEN = "ab".repeat(32);
let fetchMock, log, warn, error;

// t.mock is undone after each test, which restores fetch and console
test.beforeEach((t) => {
    process.env.RESEND_API_KEY = API_KEY;
    fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({ id: "1" }));
    log = t.mock.method(console, "log", () => {});
    warn = t.mock.method(console, "warn", () => {});
    error = t.mock.method(console, "error", () => {});
});

test.afterEach(() => {
    process.env.RESEND_API_KEY = "";
    process.env.EMAIL_FROM = "";
    process.env.APP_URL = "";
});

const signup = (body) => request(app).post("/signup")
    .send({ firstName: "Al", lastName: "Test", username: uniqueUsername(), emailId: "al@example.com", password: PASSWORD, age: 25, ...body });

const sentMail = (call = 0) => JSON.parse(fetchMock.mock.calls[call].arguments[1].body);
const logged = () => [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls].map((call) => call.arguments.join(" ")).join("\n");
const settle = () => new Promise(setImmediate);

test("a successful signup sends one email to the new user", async (t) => {
    const timeout = t.mock.method(AbortSignal, "timeout");
    const res = await signup({ emailId: "AL@Example.com" }).expect(200);
    assert.deepEqual(res.body, {
        message: "Account created. Please check your email to verify your account",
        verificationRequired: true
    });
    assert.equal(fetchMock.mock.callCount(), 1);

    const [url, options] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer " + API_KEY);
    assert.equal(options.headers["Content-Type"], "application/json");
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(timeout.mock.calls[0].arguments, [10000]);

    const mail = sentMail();
    assert.equal(mail.from, "DevMeet <onboarding@resend.dev>");
    assert.deepEqual(mail.to, ["al@example.com"]);
    assert.equal(mail.subject, "Verify your email for DevMeet");
    for (const content of [mail.html, mail.text]) {
        assert.match(content, /Hi Al,/);
        assert.match(content, /verify your email address/);
        assert.match(content, /expires in 24 hours/);
        assert.match(content, /If you did not sign up, do not click the link; ignore this message\./);
        assert.match(content, /http:\/\/localhost:7777\/verify-email\?token=[0-9a-f]{64}/);
    }
    assert.equal(options.body.includes(PASSWORD), false);
    assert.equal(logged(), "");
});

test("the name and URL are escaped, and EMAIL_FROM is used", async () => {
    process.env.EMAIL_FROM = "Team <team@example.com>";
    process.env.APP_URL = `http://x.test/?a=1&b="'<>`;
    await signup({ firstName: "<b>A</b>" }).expect(200);

    const mail = sentMail();
    assert.equal(mail.from, "Team <team@example.com>");
    assert.ok(mail.html.includes("Hi &lt;b&gt;A&lt;/b&gt;,"));
    assert.equal(mail.html.includes("<b>"), false);
    assert.ok(mail.html.includes('href="http://x.test/?a=1&amp;b=&quot;&#39;&lt;&gt;/verify-email?token='));
    assert.equal(mail.subject, "Verify your email for DevMeet");
});

test("without APP_URL the link points at localhost on PORT", async (t) => {
    process.env.PORT = "4321";
    t.after(() => { process.env.PORT = ""; });
    await signup().expect(200);
    assert.match(sentMail().text, /http:\/\/localhost:4321\/verify-email\?token=/);
});

test("invalid and duplicate signups send nothing", async () => {
    await signup({ password: "weak" }).expect(400);
    await signup({ firstName: "" }).expect(400);
    await signup({ firstName: "a".repeat(31) }).expect(400);
    assert.equal(fetchMock.mock.callCount(), 0);

    await signup().expect(200);
    await signup().expect(400);
    assert.equal(fetchMock.mock.callCount(), 1);
});

test("concurrent duplicate signups send only one email", async (t) => {
    // make both requests pass the duplicate check, so the unique index decides
    t.mock.method(User, "exists", async () => null);
    const results = await Promise.all([signup(), signup()]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    assert.equal(fetchMock.mock.callCount(), 1);
});

const failures = {
    "fetch rejects": (url, { body }) => Promise.reject(new Error(`bad header Bearer ${API_KEY} for al@example.com ${body}`)),
    "Resend answers 500": async (url, { body }) => Response.json({ message: `key ${API_KEY} cannot mail al@example.com ${body}` }, { status: 500 }),
    "the error body is not JSON": async () => new Response("oops", { status: 500 }),
};

for (const [name, implementation] of Object.entries(failures)) {
    test(`signup still succeeds when ${name}, and logs nothing sensitive`, async () => {
        fetchMock.mock.mockImplementation(implementation);
        await signup().expect(200);
        await settle();

        assert.equal(error.mock.callCount(), 1);
        assert.match(logged(), /Verification email failed/);
        const token = sentMail().text.match(/token=([0-9a-f]{64})/)[1];
        for (const secret of [API_KEY, "al@example.com", PASSWORD, token]) {
            assert.equal(logged().includes(secret), false);
        }
    });
}

test("signup does not wait for an email that never settles", { timeout: 5000 }, async () => {
    fetchMock.mock.mockImplementation(() => new Promise(() => {}));
    await signup().expect(200);
    assert.equal(fetchMock.mock.callCount(), 1);
});

test("nothing is requested without an API key", async () => {
    process.env.RESEND_API_KEY = "";
    await signup().expect(200);
    await sendVerificationEmail({ firstName: "Al", emailId: "al@example.com" }, TOKEN);

    assert.equal(fetchMock.mock.callCount(), 0);
    assert.equal(warn.mock.callCount(), 2);
    assert.equal(logged().includes("al@example.com"), false);
});
