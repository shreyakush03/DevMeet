// Dummy users for local development: "npm run seed" adds them, "npm run seed:clean"
// removes them. Both only work on a database on this machine
const bcrypt = require("bcrypt")
const mongoose = require("mongoose")
const User = require("../src/models/user")
const ConnectionRequest = require("../src/models/connectionRequest")
const Message = require("../src/models/message")
const Project = require("../src/models/project")
const Sprint = require("../src/models/sprint")
const Block = require("../src/models/block")
const Report = require("../src/models/report")
const Photo = require("../src/models/photo")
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

// the first of each pair invited the second. Tasks are [who, text, done], kudos [from, tags] and
// extension [who asks, days]; days are counted back from now
const DUMMY_SPRINTS = [
    {
        members: ["asha", "ravi"], status: "shipped", goal: "Ship a contrast checker API", durationDays: 7, startedDaysAgo: 20,
        tasks: [["asha", "Build the colour picker form", true], ["ravi", "Write the contrast endpoint", true]],
        checkIns: [["ravi", "The endpoint is done, on to the tests."]],
        // asha's are still to give
        kudos: [["ravi", ["reliable", "cleanCode"]]]
    },
    {
        members: ["asha", "ravi"], status: "active", goal: "Add saved queries to QueryLens", durationDays: 7, startedDaysAgo: 2,
        tasks: [
            ["asha", "Design the saved queries list", true], ["asha", "Hook the list up to the API", false],
            ["ravi", "Store queries per user", true], ["ravi", "Add an index for the list", false]
        ],
        checkIns: [["ravi", "Saving works. Index next."]],
        extension: ["ravi", 3]
    },
    {
        members: ["kabir", "zoya"], status: "shipped", goal: "Give tinyshell a friendly landing page", durationDays: 3, startedDaysAgo: 10,
        tasks: [["kabir", "Write the feature list", true], ["zoya", "Design and build the page", true]],
        checkIns: [["zoya", "Page is live, tweaking the palette."]],
        kudos: [["kabir", ["creative", "communicator"]], ["zoya", ["helpful", "problemSolver"]]]
    }
]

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
        for (const [index, [fromUserId, toUserId, text]] of chat.entries()) {
            // ravi hasn't read the last one
            await Message.create({ fromUserId, toUserId, text, unread: index === chat.length - 1 || undefined })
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

    await Sprint.init()
    // a pair that already has a sprint is left as it is
    const seededPairs = new Set()
    for (const { members } of DUMMY_SPRINTS) {
        const pairKey = Sprint.getPairKey(users[members[0]]._id, users[members[1]]._id)
        if (await Sprint.exists({ pairKey })) {
            seededPairs.add(pairKey)
        }
    }
    for (const { members, status, startedDaysAgo, tasks, checkIns, kudos = [], extension, ...sprint } of DUMMY_SPRINTS) {
        const [inviterId, inviteeId] = members.map((name) => users[name]._id)
        const pairKey = Sprint.getPairKey(inviterId, inviteeId)
        if (seededPairs.has(pairKey)) {
            continue
        }
        const startsAt = new Date(Date.now() - startedDaysAgo * Sprint.DAY_MS)
        const endsAt = new Date(startsAt.getTime() + sprint.durationDays * Sprint.DAY_MS)
        const checkedInAt = new Date(startsAt.getTime() + Sprint.DAY_MS)
        const asked = extension && { userId: users[extension[0]]._id, day: new Date().toISOString().slice(0, 10) }
        await Sprint.create({
            ...sprint,
            inviterId,
            inviteeId,
            pairKey,
            status,
            startsAt,
            endsAt,
            tasks: tasks.map(([owner, text, done]) => ({ ownerId: users[owner]._id, text, done })),
            checkIns: checkIns.map(([author, text]) => ({
                userId: users[author]._id, text, day: checkedInAt.toISOString().slice(0, 10), createdAt: checkedInAt
            })),
            kudos: kudos.map(([author, tags]) => ({ fromUserId: users[author]._id, tags })),
            ...(extension ? {
                extension: { requestedBy: asked.userId, days: extension[1], status: "pending", requestedAt: new Date() },
                extensionRequests: [asked]
            } : {}),
            ...(status === "shipped" ? { finishedAt: endsAt, shippedBy: [inviterId, inviteeId] } : {})
        })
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
    await Sprint.deleteMany({ $or: [{ inviterId: { $in: ids } }, { inviteeId: { $in: ids } }] })
    await Block.deleteMany({ $or: [{ blockerId: { $in: ids } }, { blockedId: { $in: ids } }] })
    await Report.deleteMany({ $or: [{ reporterId: { $in: ids } }, { reportedId: { $in: ids } }] })
    await Photo.deleteMany({ userId: { $in: ids } })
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
