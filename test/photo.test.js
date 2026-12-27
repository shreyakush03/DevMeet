const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const sharp = require("sharp");
const mongoose = require("mongoose");
const { OAuth2Client } = require("google-auth-library");
const { app, request, PASSWORD, useDatabase, createUser, connect } = require("./helpers");
const User = require("../src/models/user");
const Photo = require("../src/models/photo");
const { photoStore, signupStore, googleStore } = require("../src/middlewares/rateLimit");
const { cleanSeed } = require("../scripts/seed");
const { suspendUser, unsuspendUser } = require("../scripts/suspend");

useDatabase();

const INVALID = { message: "This file isn't a usable image", code: "INVALID_IMAGE" };
const UNSUPPORTED = { message: "Use a JPEG, PNG or WebP image", code: "UNSUPPORTED_TYPE" };
const TOO_LARGE = { message: "The photo must be at most 5 MB", code: "TOO_LARGE" };
const NOT_FOUND = { message: "Photo not found" };
const BAD_URL = "Error : Enter a full http:// or https:// photo address";
const MB = 1024 * 1024;

test.beforeEach(async () => {
    await Promise.all([photoStore, signupStore, googleStore].map((store) => store.resetAll()));
});

const picture = (width = 800, height = 600, background = { r: 200, g: 30, b: 30 }, channels = 3) =>
    sharp({ create: { width, height, channels, background } });

const upload = (user, body, type = "image/jpeg") => {
    const req = user.agent.put("/profile/photo");
    if (type) {
        req.set("Content-Type", type);
    }
    // as it is: superagent would turn a Buffer with a JSON type into JSON
    return req.serialize((data) => data).send(body);
};

const download = (url) => request(app).get(url).buffer(true).parse((res, done) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => done(null, Buffer.concat(chunks)));
});

// uploads and returns the served JPEG
const roundTrip = async (user, body, type) => {
    const saved = await upload(user, body, type).expect(200);
    const res = await download(saved.body.user.photoUrl).expect(200);
    return res.body;
};

const stored = async (user) => (await User.findById(user.id).lean()).photoUrl;
const photos = (user) => Photo.countDocuments({ userId: user.id });

test("JPEG, PNG and WebP are saved as a JPEG, under a new path each time", async () => {
    const al = await createUser("Al");
    const urls = [];
    for (const format of ["jpeg", "png", "webp"]) {
        const res = await upload(al, await picture().toFormat(format).toBuffer(), "image/" + format).expect(200);
        assert.equal(res.body.message, "Photo saved");
        const { user } = res.body;
        assert.match(user.photoUrl, new RegExp(`^/photos/${al.id}\\?v=[0-9a-f]+$`));
        assert.equal(user._id, al.id);
        assert.equal(user.hasPassword, true);
        for (const field of ["password", "data", "sessionVersion", "emailKey"]) {
            assert.equal(field in user, false, field);
        }
        assert.equal(await stored(al), user.photoUrl);
        urls.push(user.photoUrl);
        const served = await download(user.photoUrl).expect(200);
        assert.equal((await sharp(served.body).metadata()).format, "jpeg");
    }
    assert.equal(new Set(urls).size, 3);
    assert.equal(await photos(al), 1);
});

test("the photo is served with its headers, and the query string is ignored", async () => {
    const al = await createUser("Al");
    await upload(al, await picture().jpeg().toBuffer()).expect(200);
    for (const url of ["/photos/" + al.id, `/photos/${al.id}?v=old&x=1`]) {
        const res = await download(url).expect(200);
        assert.equal(res.headers["content-type"], "image/jpeg");
        assert.equal(res.headers["x-content-type-options"], "nosniff");
        assert.equal(res.headers["content-security-policy"], "default-src 'none'");
        assert.equal(res.headers["cross-origin-resource-policy"], "cross-origin");
        assert.equal(res.headers["cache-control"], "public, max-age=86400");
        assert.equal(res.body.subarray(0, 2).toString("hex"), "ffd8");
    }
});

test("large pictures are cropped to 640x640 and small ones are not enlarged", async () => {
    const al = await createUser("Al");
    for (const [width, height, expected] of [[2000, 1000, [640, 640]], [700, 900, [640, 640]], [100, 80, [100, 80]]]) {
        const meta = await sharp(await roundTrip(al, await picture(width, height).jpeg().toBuffer())).metadata();
        assert.deepEqual([meta.width, meta.height], expected, `${width}x${height}`);
    }
});

test("the EXIF orientation is applied and no metadata is kept", async () => {
    const al = await createUser("Al");
    // red on the left, blue on the right. Orientation 6 turns it upright, so red ends on top
    const blue = await picture(20, 20, { r: 0, g: 0, b: 255 }).png().toBuffer();
    const input = await picture(40, 20, { r: 255, g: 0, b: 0 })
        .composite([{ input: blue, left: 20, top: 0 }])
        .withExif({ IFD0: { Copyright: "secret" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "51/1 30/1 0/1" } })
        .withMetadata({ orientation: 6 })
        .jpeg().toBuffer();
    assert.ok((await sharp(input).metadata()).exif);

    const output = await roundTrip(al, input);
    const meta = await sharp(output).metadata();
    assert.deepEqual([meta.width, meta.height], [20, 40]);
    for (const field of ["exif", "icc", "xmp", "iptc", "orientation"]) {
        assert.equal(meta[field], undefined, field);
    }
    assert.equal(output.includes("secret"), false);
    const { data, info } = await sharp(output).raw().toBuffer({ resolveWithObject: true });
    const pixel = (x, y) => [...data.subarray((y * info.width + x) * info.channels).subarray(0, 3)];
    assert.ok(pixel(10, 5)[0] > 200 && pixel(10, 5)[2] < 60);
    assert.ok(pixel(10, 35)[2] > 200 && pixel(10, 35)[0] < 60);
});

test("transparency becomes white and an animation keeps its first frame", async () => {
    const al = await createUser("Al");
    const clear = await picture(10, 10, { r: 0, g: 0, b: 0, alpha: 0 }, 4).png().toBuffer();
    const white = await sharp(await roundTrip(al, clear, "image/png")).raw().toBuffer();
    assert.ok(white.every((value) => value > 250));

    // two frames of 10x10, red then blue
    const pixels = Buffer.alloc(10 * 20 * 3);
    for (let i = 0; i < pixels.length; i += 3) {
        pixels[i < pixels.length / 2 ? i : i + 2] = 255;
    }
    const animation = await sharp(pixels, { raw: { width: 10, height: 20, channels: 3, pageHeight: 10 } })
        .webp({ loop: 0, delay: [100, 100] }).toBuffer();
    assert.equal((await sharp(animation).metadata()).pages, 2);
    const output = await roundTrip(al, animation, "image/webp");
    const meta = await sharp(output).metadata();
    assert.deepEqual([meta.width, meta.height], [10, 10]);
    const [r, , b] = await sharp(output).raw().toBuffer();
    assert.ok(r > 200 && b < 60);
});

test("unusable images are refused and nothing is stored", async () => {
    const al = await createUser("Al");
    const noise = await sharp({ create: { width: 200, height: 200, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 40 } } })
        .png().toBuffer();
    const half = async (format) => {
        const whole = await sharp(noise).toFormat(format).toBuffer();
        return whole.subarray(0, Math.floor(whole.length / 2));
    };
    const cases = {
        empty: Buffer.alloc(0),
        text: Buffer.from("not an image"),
        svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'),
        gif: await picture(10, 10).gif().toBuffer(),
        tiff: await picture(10, 10).tiff().toBuffer(),
        heicHeader: Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic", "binary"),
        truncatedJpeg: await half("jpeg"),
        truncatedPng: await half("png"),
        truncatedWebp: await half("webp"),
        // 64 million pixels in a small file
        hugeDimensions: await picture(8000, 8000).png().toBuffer()
    };
    assert.ok(cases.hugeDimensions.length < 5 * MB);
    for (const [name, body] of Object.entries(cases)) {
        photoStore.resetAll();
        const res = await upload(al, body);
        assert.equal(res.status, 400, name);
        assert.deepEqual(res.body, INVALID, name);
    }
    // no body at all
    const bare = await al.agent.put("/profile/photo").set("Content-Type", "image/png").expect(400);
    assert.deepEqual(bare.body, INVALID);
    assert.equal(await photos(al), 0);
    assert.equal(await stored(al), undefined);
});

test("the content decides, not the header, among the three formats", async () => {
    const al = await createUser("Al");
    await upload(al, await picture().png().toBuffer(), "image/jpeg").expect(200);
    const res = await upload(al, await picture(10, 10).gif().toBuffer(), "image/png").expect(400);
    assert.deepEqual(res.body, INVALID);
});

test("another or no content type is refused", async () => {
    const al = await createUser("Al");
    const body = await picture().jpeg().toBuffer();
    for (const type of ["image/gif", "image/svg+xml", "text/plain", "multipart/form-data; boundary=x", "application/octet-stream", null]) {
        const res = await upload(al, body, type).expect(415);
        assert.deepEqual(res.body, UNSUPPORTED, String(type));
    }
    // not left to the JSON parser, whose errors have another shape
    for (const json of ['{"a":1}', "{broken"]) {
        const res = await upload(al, json, "application/json").expect(415);
        assert.deepEqual(res.body, UNSUPPORTED);
    }
    const gzip = await upload(al, body).set("Content-Encoding", "gzip").expect(415);
    assert.deepEqual(gzip.body, UNSUPPORTED);
    await upload(al, body, "IMAGE/JPEG; charset=binary").expect(200);
});

test("a body over 5 MB is refused", async () => {
    const al = await createUser("Al");
    const res = await upload(al, Buffer.alloc(5 * MB + 1)).expect(413);
    assert.deepEqual(res.body, TOO_LARGE);
    // exactly 5 MB is read, and then found to be no image
    assert.deepEqual((await upload(al, Buffer.alloc(5 * MB)).expect(400)).body, INVALID);
    assert.equal(await photos(al), 0);
});

test("an aborted upload stores nothing and the server keeps answering", async (t) => {
    const al = await createUser("Al");
    const logged = t.mock.method(console, "error", () => {});
    const cookie = (await al.agent.post("/login").send({ emailId: al.emailId, password: PASSWORD }).expect(200))
        .headers["set-cookie"][0].split(";")[0];
    const server = app.listen(0);
    t.after(() => server.close());
    const closed = new Promise((resolve) => server.once("request", (req) => req.once("close", resolve)));
    const req = http.request({
        port: server.address().port, method: "PUT", path: "/profile/photo",
        headers: { Cookie: cookie, "Content-Type": "image/jpeg", "Content-Length": 1000 }
    });
    req.on("error", () => {});
    server.once("request", () => setTimeout(() => req.destroy(), 100));
    req.write(Buffer.alloc(10));
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(logged.mock.callCount(), 0);
    assert.equal(await photos(al), 0);
    await al.agent.get("/profile/view").expect(200);
});

test("a database failure answers 500", async (t) => {
    const al = await createUser("Al");
    t.mock.method(console, "error", () => {});
    t.mock.method(Photo, "updateOne", async () => { throw new Error("down"); });
    const res = await upload(al, await picture().jpeg().toBuffer()).expect(500);
    assert.deepEqual(res.body, { message: "Please try again later", code: "SERVER_ERROR" });
    assert.equal(await stored(al), undefined);
});

test("anonymous requests are turned away without waiting for the body", async (t) => {
    const server = app.listen(0);
    t.after(() => server.close());
    // announces a body and never sends it: an answer shows that nothing waited to buffer it
    const req = http.request({
        port: server.address().port, method: "PUT", path: "/profile/photo",
        headers: { "Content-Type": "image/jpeg", "Content-Length": 4 * MB }
    });
    t.after(() => req.destroy());
    req.on("error", () => {});
    req.flushHeaders();
    const status = await new Promise((resolve) => req.on("response", (res) => resolve(res.statusCode)));
    assert.equal(status, 401);
    await request(app).delete("/profile/photo").expect(401);
});

test("20 uploads an hour per user, failed ones included", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    const body = await picture(10, 10).jpeg().toBuffer();
    for (let i = 0; i < 20; i++) {
        await upload(al, i ? body : Buffer.from("x")).expect(i ? 200 : 400);
    }
    const res = await upload(al, body).expect(429);
    assert.deepEqual(res.body, { message: "Too many uploads. Please try again later", code: "TOO_MANY_REQUESTS" });
    await upload(bo, body).expect(200);
    await al.agent.delete("/profile/photo").expect(200);
});

test("concurrent uploads leave one photo and a working link", async () => {
    const al = await createUser("Al");
    const body = await picture().jpeg().toBuffer();
    const results = await Promise.all(Array.from({ length: 6 }, () => upload(al, body)));
    assert.deepEqual(results.map((res) => res.status), Array(6).fill(200));
    assert.equal(await Photo.countDocuments(), 1);
    await download(await stored(al)).expect(200);
});

test("uploads and removals at once never leave a dead link or an orphan", async () => {
    const al = await createUser("Al");
    const body = await picture(10, 10).jpeg().toBuffer();
    await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
        i % 2 ? al.agent.delete("/profile/photo").expect(200) : upload(al, body).expect(200)));
    assert.equal(await photos(al), await stored(al) ? 1 : 0);
});

test("removing clears any photoUrl and can be repeated", async () => {
    const al = await createUser("Al");
    await upload(al, await picture().jpeg().toBuffer()).expect(200);
    for (let i = 0; i < 2; i++) {
        const res = await al.agent.delete("/profile/photo").expect(200);
        assert.equal(res.body.message, "Photo removed");
        assert.equal(res.body.user._id, al.id);
        assert.equal(res.body.user.hasPassword, true);
        assert.equal("photoUrl" in res.body.user, false);
        assert.equal("password" in res.body.user, false);
        assert.equal(await photos(al), 0);
        assert.deepEqual((await download("/photos/" + al.id).expect(404)).body.toString(), JSON.stringify(NOT_FOUND));
    }
    await User.updateOne({ _id: al.id }, { photoUrl: "https://img.test/google.png" });
    await al.agent.delete("/profile/photo").expect(200);
    assert.equal(await stored(al), undefined);
});

test("profile edit takes only an empty, unchanged or full web address", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    const body = await picture().jpeg().toBuffer();
    const url = (await upload(al, body).expect(200)).body.user.photoUrl;
    const theirs = (await upload(bo, body).expect(200)).body.user.photoUrl;
    const edit = (photoUrl) => al.agent.patch("/profile/edit").send({ photoUrl, about: "Changed" });

    for (const bad of [
        theirs, "/photos/" + al.id, "photos/x", "//img.test/a.png", "img.test/a.png", "ftp://img.test/a.png",
        "javascript:alert(1)", "data:image/png;base64,AA==", "http://", "https://img.test/a b.png",
        "https://img.test/" + "a".repeat(2000), 5, null, ["https://img.test/a.png"]
    ]) {
        const res = await edit(bad).expect(400);
        assert.equal(res.text, BAD_URL, JSON.stringify(bad));
    }
    assert.equal(await stored(al), url);
    assert.notEqual((await User.findById(al.id).lean()).about, "Changed");

    // the stored value, as a whole form sends it
    await edit(url).expect(200);
    assert.equal(await photos(al), 1);
    await al.agent.patch("/profile/edit").send({ about: "Hi" }).expect(200);
    assert.equal(await photos(al), 1);

    const longest = "https://img.test/" + "a".repeat(2000 - "https://img.test/".length);
    for (const good of [longest, "http://localhost:5173/me.png", ""]) {
        await edit(good).expect(200);
        assert.equal(await stored(al), good);
    }
    assert.equal(await photos(al), 0);
    assert.equal(await photos(bo), 1);

    for (const next of ["https://img.test/a.png", ""]) {
        await upload(al, body).expect(200);
        await edit(next).expect(200);
        assert.equal(await photos(al), 0);
    }
});

test("photos of suspended, underage and deleted users are not served, but kept", async () => {
    const al = await createUser("Al");
    await upload(al, await picture().jpeg().toBuffer()).expect(200);
    const url = "/photos/" + al.id;
    const hidden = async () => {
        const res = await request(app).get(url).expect(404);
        assert.deepEqual(res.body, NOT_FOUND);
        assert.equal(await photos(al), 1);
    };

    await suspendUser("al_user");
    await hidden();
    await unsuspendUser("al_user");
    await download(url).expect(200);

    await User.updateOne({ _id: al.id }, { age: 17 });
    await hidden();
    await User.updateOne({ _id: al.id }, { $unset: { age: 1 } });
    await download(url).expect(200);

    await User.deleteOne({ _id: al.id });
    await hidden();

    for (const id of ["abc", "g".repeat(24), "a".repeat(24), "a".repeat(25)]) {
        const res = await request(app).get("/photos/" + id).expect(404);
        assert.deepEqual(res.body, NOT_FOUND);
    }
});

test("no user response contains image data", async () => {
    const [al, bo] = [await createUser("Al"), await createUser("Bo")];
    const url = (await upload(al, await picture().jpeg().toBuffer()).expect(200)).body.user.photoUrl;
    await connect(al, bo);
    const login = await request(app).post("/login").send({ emailId: al.emailId, password: PASSWORD }).expect(200);
    const responses = [
        login, await al.agent.get("/profile/view").expect(200), await bo.agent.get("/user/connection").expect(200),
        await al.agent.patch("/profile/edit").send({ about: "Hi" }).expect(200)
    ];
    for (const res of responses) {
        assert.ok(res.text.includes(url));
        assert.ok(res.text.length < 2000);
        assert.doesNotMatch(res.text, /"data":\{|"type":"Buffer"|\/9j\//);
    }
    assert.equal("data" in (await User.findById(al.id).lean()), false);
});

const googleAs = (t, email) => {
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
        getPayload: () => ({ sub: "g-1", email, email_verified: true, given_name: "Al", picture: "https://img.test/g.png" })
    }));
    return request(app).post("/auth/google").send({ credential: "token" });
};

test("a Google takeover deletes the previous holder's photo, linking keeps it", async (t) => {
    const signUp = async (name) => {
        const user = await createUser(name);
        const emailId = name.toLowerCase() + "@gmail.com";
        await User.updateOne({ _id: user.id }, { emailId, emailKey: emailId });
        await upload(user, await picture().jpeg().toBuffer()).expect(200);
        return { ...user, emailId };
    };
    const al = await signUp("Al");
    await User.updateOne({ _id: al.id }, { emailVerified: false });
    const res = await googleAs(t, al.emailId).expect(200);
    assert.equal(res.body._id, al.id);
    assert.equal(res.body.photoUrl, "https://img.test/g.png");
    assert.equal(await photos(al), 0);

    await User.deleteMany({});
    const bo = await signUp("Bo");
    const url = await stored(bo);
    assert.equal((await googleAs(t, bo.emailId).expect(200)).body.photoUrl, url);
    assert.equal(await photos(bo), 1);
});

test("replacing an expired signup deletes its photo", async () => {
    const al = await createUser("Al");
    await upload(al, await picture().jpeg().toBuffer()).expect(200);
    await User.updateOne({ _id: al.id }, { emailVerified: false, verifyTokenExpires: new Date(0) });
    await request(app).post("/signup")
        .send({ firstName: "New", lastName: "Al", username: "al_new", emailId: al.emailId, password: PASSWORD, age: 25 })
        .expect(200);
    assert.equal(await User.exists({ _id: al.id }), null);
    assert.equal(await Photo.countDocuments(), 0);
});

test("cleaning the seed removes the dummies' photos only", async () => {
    const [dummy, real] = [await createUser("Dummy"), await createUser("Real")];
    const body = await picture().jpeg().toBuffer();
    for (const user of [dummy, real]) {
        await upload(user, body).expect(200);
    }
    await User.updateOne({ _id: dummy.id }, { emailId: "dummy@devmeet.test" });
    assert.equal(await cleanSeed(), 1);
    assert.equal(await photos(dummy), 0);
    assert.equal(await photos(real), 1);
});
