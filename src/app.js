require("dotenv").config();
require("./config/hosting").applyHostingDefaults();
const express = require("express");
const cookieParser = require("cookie-parser");
const cors = require("cors");

const app = express();

// number of proxies in front of the server, so that req.ip is the client's address
const proxyHops = Number(process.env.TRUST_PROXY);
if (Number.isInteger(proxyHops) && proxyHops > 0) {
    app.set("trust proxy", proxyHops);
}

app.use(
    cors({
        origin: process.env.FRONTEND_URL,
        credentials: true
    })
);

app.use(cookieParser());
// before the JSON parser: an upload is a raw image, read by its own route after the login
app.use("/", require("./routes/photo"));
app.use(express.json());

const authRouter = require("./routes/auth");
const profileRouter = require("./routes/profile");
const requestRouter = require("./routes/request");
const userRouter = require("./routes/user");
const chatRouter = require("./routes/chat");
const usernameRouter = require("./routes/username");
const verifyRouter = require("./routes/verify");
const googleRouter = require("./routes/google");
const passwordRouter = require("./routes/password");
const projectRouter = require("./routes/project");
const sprintRouter = require("./routes/sprint");
const notificationRouter = require("./routes/notification");
const safetyRouter = require("./routes/safety");

app.get("/", (req, res) => {
    res.send("Welcome to DevTinder API Server!");
});

app.use("/", authRouter);
app.use("/", verifyRouter);
app.use("/", googleRouter);
app.use("/", passwordRouter);
app.use("/", profileRouter);
app.use("/", requestRouter);
app.use("/", userRouter);
app.use("/", chatRouter);
app.use("/", usernameRouter);
app.use("/", projectRouter);
app.use("/", sprintRouter);
app.use("/", notificationRouter);
app.use("/", safetyRouter);

const connectDb = require("./config/database");
const { isVerificationRequired } = require("./utils/verification");
const { attachRealtime } = require("./realtime");
const { getFrontendDir, withFrontend } = require("./config/hosting");

// only start the server when run directly, so that tests can import the app
if (require.main === module) {
    if (!process.env.JWT_SECRET) {
        console.error("Missing required environment variable JWT_SECRET. Set it in your .env file.");
        process.exit(1);
    }

    // without working verification email no new user could log in
    if (process.env.NODE_ENV === "production" && isVerificationRequired()) {
        const missing = ["RESEND_API_KEY", "EMAIL_FROM", "APP_URL"].filter((name) => !process.env[name]);
        if (missing.length) {
            console.error("Missing required environment variables in production: " + missing.join(", "));
            process.exit(1);
        }
    }

    connectDb()
        .then(() => {
            console.log("Database connection established");

            const PORT = process.env.PORT || 7777;

            const frontendDir = getFrontendDir();
            const server = (frontendDir ? withFrontend(app, frontendDir) : app).listen(PORT, () => {
                console.log(`Server is successfully listening on port ${PORT}`);
            });
            attachRealtime(server, frontendDir ? { path: "/api/socket.io" } : {});
        })
        .catch((err) => {
            // by name only: the message can quote the connection string
            console.error("Database connection failed:", err.name);
            // so that a host reports it instead of waiting for a server that never starts
            process.exit(1);
        });
}

module.exports = app;
