// Dummy users for local development: "npm run seed" adds them, "npm run seed:clean"
// removes them. Both only work on a database on this machine
const bcrypt = require("bcrypt")
const mongoose = require("mongoose")
const User = require("../src/models/user")
const ConnectionRequest = require("../src/models/connectionRequest")
const Message = require("../src/models/message")
const Project = require("../src/models/project")
const { isUsernameClash } = require("../src/utils/username")

// .test is reserved, so no real mailbox can have these addresses
const DOMAIN = "devmeet.test"
const PASSWORD = "Dummy@1234"
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"]

const profile = (username, firstName, lastName, age, gender, about, skills) => ({
    username, firstName, lastName, age, gender, about, skills, emailId: `${username}@${DOMAIN}`
})

const DUMMY_USERS = [
    profile("asha", "Asha", "Verma", 26, "female", "Frontend developer who cares about accessible UIs", ["React", "TypeScript", "CSS"]),
    profile("ravi", "Ravi", "Sharma", 29, "male", "Backend engineer, happiest next to a query plan", ["Node.js", "MongoDB", "Redis"]),
    profile("meera", "Meera", "Iyer", 24, "female", "Data science student looking for side projects", ["Python", "Pandas", "SQL"]),
    profile("arjun", "Arjun", "Nair", 31, "male", "DevOps person. I automate the boring parts", ["Kubernetes", "Terraform", "AWS"]),
    profile("priya", "Priya", "Das", 27, "female", "Building Android apps and learning iOS", ["Kotlin", "Swift", "Firebase"]),
    profile("kabir", "Kabir", "Khan", 33, "male", "Systems programmer and open source maintainer", ["Rust", "C++", "Linux"]),
    profile("neha", "Neha", "Gupta", 28, "female", "Full stack developer who likes hackathons", ["Vue", "Django", "PostgreSQL"]),
    profile("sam", "Sam", "Dsouza", 25, "others", "Game developer with a soft spot for shaders", ["Unity", "C#", "Blender"]),
    profile("vikram", "Vikram", "Rao", 36, "male", "Architect who still writes code every day", ["Java", "Spring", "Kafka"]),
    profile("zoya", "Zoya", "Ali", 23, "female", "Designer turned developer", ["Figma", "Svelte", "JavaScript"]),
    profile("dev", "Dev", "Patel", 30, "male", "Security engineer. I read your headers", ["Go", "OWASP", "Burp Suite"]),
    profile("noor", "Noor", "Fatima", 29, "others", "ML engineer putting models into production", ["PyTorch", "FastAPI", "Docker"])
]

// asha sees ravi's as a connection and those of public accounts, but not meera's
const DUMMY_PROJECTS = [
    { owner: "meera", title: "Mess Menu Predictor", description: "Guesses tomorrow's hostel lunch from two years of menus.", techStack: ["Python", "Pandas"] },
    { owner: "asha", title: "Contrast Buddy", description: "Checks a page's colours for readability and suggests the nearest accessible ones.", techStack: ["React", "TypeScript"] },
    { owner: "ravi", title: "QueryLens", description: "Explains slow MongoDB queries in plain words and suggests an index.", techStack: ["Node.js", "MongoDB"] },
    { owner: "kabir", isPublic: true, title: "tinyshell", description: "A small Unix shell with pipes and job control, written to learn how shells work.", techStack: ["Rust", "Linux"] },
    { owner: "sam", isPublic: true, title: "Lantern Cave", description: "A short puzzle game where light is the only tool you have.", techStack: ["Unity", "C#", "Blender"] },
    { owner: "zoya", isPublic: true, title: "Palette Pocket", description: "Turns a photo into a colour palette and exports it to CSS or Figma.", techStack: ["Svelte", "Figma"] }
]

const PENDING_FOR_ASHA = ["meera", "arjun", "priya"]

// why the database must not be touched, or null
const getRefusalReason = ({ NODE_ENV, DB_CONNECTION_STRING: uri } = process.env) => {
    if (NODE_ENV === "production") {
        return "NODE_ENV is production"
    }
    if (!uri) {
        return "DB_CONNECTION_STRING is not set"
    }
    // the hosts follow the optional credentials, and every one of them must be local
    const hosts = /^mongodb:\/\/(?:[^@/?]*@)?([^/?]+)/.exec(uri)?.[1].split(",")
    const isLocal = hosts?.every((host) => LOCAL_HOSTS.includes(host.replace(/:\d+$/, "").toLowerCase()))
    return isLocal ? null : "the database is not on localhost, 127.0.0.1 or [::1]"
}

// the first free one of name, name_dev, name_dev2, ...
const createWithFreeUsername = async (fields) => {
    for (let n = 0; n < 100; n++) {
        const username = n === 0 ? fields.username : `${fields.username}_dev${n > 1 ? n : ""}`
        if (await User.exists({ username })) {
            continue
        }
        try {
            return await User.create({ ...fields, username })
        } catch (err) {
            if (!isUsernameClash(err)) {
                throw err
            }
        }
    }
    throw new Error("No free username for " + fields.emailId)
}

// expects an open connection. Existing accounts and requests are left as they are,
// so it can be run again
const seed = async () => {
    // the unique indexes must exist before anything is added
    await User.init()
    const password = await bcrypt.hash(PASSWORD, 10)

    const users = {}
    for (const dummy of DUMMY_USERS) {
        users[dummy.username] = await User.findOne({ emailId: dummy.emailId })
            || await createWithFreeUsername({ ...dummy, password, emailVerified: true })
    }

    // one request per pair, whichever side sent it
    const requestBetween = async (from, to, status) => {
        const [fromUserId, toUserId] = [users[from]._id, users[to]._id]
        return await ConnectionRequest.findOne({
            $or: [{ fromUserId, toUserId }, { fromUserId: toUserId, toUserId: fromUserId }]
        }) || ConnectionRequest.create({ fromUserId, toUserId, status })
    }

    const match = await requestBetween("ravi", "asha", "accepted")
    for (const name of PENDING_FOR_ASHA) {
        await requestBetween(name, "asha", "interested")
    }

    const [asha, ravi] = [users.asha._id, users.ravi._id]
    const hasChat = await Message.exists({
        $or: [{ fromUserId: asha, toUserId: ravi }, { fromUserId: ravi, toUserId: asha }]
    })
    if (match.status === "accepted" && !hasChat) {
        const chat = [
            [ravi, asha, "Hi Asha! Your work on accessible UIs looks great."],
            [asha, ravi, "Thanks Ravi! I could use some help with the API side."],
            [ravi, asha, "Happy to. Shall we pair on it this weekend?"],
            [asha, ravi, "Saturday morning works for me."]
        ]
        // one at a time, so that their ids follow the order of the conversation
        for (const [fromUserId, toUserId, text] of chat) {
            await Message.create({ fromUserId, toUserId, text })
        }
    }

    for (const { owner, isPublic, ...project } of DUMMY_PROJECTS) {
        const ownerId = users[owner]._id
        if (await Project.exists({ ownerId })) {
            continue
        }
        await Project.create({ ...project, ownerId })
        if (isPublic) {
            await User.updateOne({ _id: ownerId }, { isPublic })
        }
    }

    return DUMMY_USERS.map(({ username }) => ({
        emailId: users[username].emailId,
        username: users[username].username
    }))
}

// removes the dummy users and everything involving them, and returns their number
const cleanSeed = async () => {
    const users = await User.find({ emailId: { $regex: `@${DOMAIN.replace(".", "\\.")}$`, $options: "i" } })
        .select("_id")
    const ids = users.map((user) => user._id)
    const involved = { $or: [{ fromUserId: { $in: ids } }, { toUserId: { $in: ids } }] }

    // the users last, so that an interrupted run can be repeated
    await ConnectionRequest.deleteMany(involved)
    await Message.deleteMany(involved)
    await Project.deleteMany({ ownerId: { $in: ids } })
    await User.deleteMany({ _id: { $in: ids } })
    return ids.length
}

const main = async () => {
    require("dotenv").config({ quiet: true })

    const reason = getRefusalReason()
    if (reason) {
        console.error("Refusing to run: " + reason + ". Dummy users are for a local development database only")
        process.exitCode = 1
        return
    }

    try {
        // not connectDb: its fallback could write to another database than the one checked
        await mongoose.connect(process.env.DB_CONNECTION_STRING)
        if (process.argv.includes("--clean")) {
            console.log(`Removed ${await cleanSeed()} dummy users`)
        } else {
            const logins = await seed()
            console.log(`Dummy logins, all with the password ${PASSWORD}`)
            for (const { emailId, username } of logins) {
                console.log(`  ${emailId}  (${username})`)
            }
        }
    } catch (err) {
        // the name only: connection errors can quote the URI
        console.error("Seeding failed: " + err.name + ". Is MongoDB running?")
        process.exitCode = 1
    } finally {
        await mongoose.disconnect()
    }
}

if (require.main === module) {
    main()
}

module.exports = { seed, cleanSeed, getRefusalReason, DUMMY_USERS, PASSWORD }
