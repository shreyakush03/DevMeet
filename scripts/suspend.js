// Suspended accounts: "npm run suspend -- <username or user id>" suspends one,
// "npm run suspend -- --undo <username or user id>" lifts it and "npm run suspend -- --list"
// lists them. There is deliberately no HTTP way to do this
const mongoose = require("mongoose")
const User = require("../src/models/user")
const Report = require("../src/models/report")
const { cancelOpenSprints } = require("../src/utils/block")
const { RESET_FIELDS } = require("../src/utils/password")
const { clean } = require("./reports")

const USAGE = "Usage: npm run suspend -- [--undo] <username or user id>, or npm run suspend -- --list"

// 24 hex digits are an id, anything else a username, with or without the @
const getUserFilter = (value) => /^[0-9a-f]{24}$/i.test(value)
    ? { _id: value }
    : { username: value.replace(/^@/, "").toLowerCase() }

const describe = ({ _id, username }) => `${clean(username || "(no username)")} ${_id}`

// expects an open connection. null when there is no such account.
// Can be repeated: the date stays, and the cleanup runs again
const suspendUser = async (value) => {
    // one atomic update. $min keeps the date of an earlier suspension, and raising
    // sessionVersion ends every session
    const user = await User.findOneAndUpdate(
        getUserFilter(value),
        { $min: { suspendedAt: new Date() }, $inc: { sessionVersion: 1 }, $unset: RESET_FIELDS },
        { returnDocument: "after" }
    ).select("username")
    if (!user) {
        return null
    }
    // with everyone, so that no partner's track record suffers
    await cancelOpenSprints({ $or: [{ inviterId: user._id }, { inviteeId: user._id }] })
    const { modifiedCount } = await Report.updateMany({ reportedId: user._id, status: "open" }, { status: "closed" })
    return { account: describe(user), closedReports: modifiedCount }
}

// null when there is no such account. Reports stay closed and sprints cancelled
const unsuspendUser = async (value) => {
    const user = await User.findOneAndUpdate(getUserFilter(value), { $unset: { suspendedAt: 1 } })
        .select("username")
    return user && { account: describe(user) }
}

// the suspended accounts, longest suspended first, without any email address
const listSuspended = async () => {
    const users = await User.find({ suspendedAt: { $ne: null } })
        .sort({ suspendedAt: 1, _id: 1 })
        .select("username suspendedAt")
        .lean()
    return users.map((user) => `${describe(user)} ${user.suspendedAt.toISOString()}`)
}

// what the arguments ask for, or null when they make no sense
const parseArguments = (args) => {
    if (args.length === 1 && args[0] === "--list") {
        return { action: "list" }
    }
    const undo = args[0] === "--undo"
    const [value, ...rest] = undo ? args.slice(1) : args
    // a lone @ names nobody
    if (rest.length || !value?.replace(/^@/, "") || value.startsWith("-")) {
        return null
    }
    return { action: undo ? "undo" : "suspend", value }
}

const run = async ({ action, value }) => {
    if (action === "list") {
        const users = await listSuspended()
        console.log(users.length ? users.join("\n") : "No suspended accounts")
        return
    }
    const result = await (action === "undo" ? unsuspendUser : suspendUser)(value)
    if (!result) {
        console.error("No account with that username or id")
        process.exitCode = 1
    } else if (action === "undo") {
        console.log(`Suspension lifted: ${result.account}`)
    } else {
        console.log(`Suspended: ${result.account}\nOpen reports closed: ${result.closedReports}`)
    }
}

const main = async () => {
    require("dotenv").config({ quiet: true })

    const command = parseArguments(process.argv.slice(2))
    if (!command) {
        console.error(USAGE)
        process.exitCode = 1
        return
    }
    const uri = process.env.DB_CONNECTION_STRING
    if (!uri) {
        console.error("DB_CONNECTION_STRING is not set")
        process.exitCode = 1
        return
    }

    try {
        // the database may be the live one: no collections or indexes are built from here
        await mongoose.connect(uri, { autoIndex: false, autoCreate: false })
        await run(command)
    } catch (err) {
        // the name only: connection errors can quote the URI
        console.error("Suspend command failed: " + err.name)
        process.exitCode = 1
    } finally {
        await mongoose.disconnect()
    }
}

if (require.main === module) {
    main()
}

module.exports = { suspendUser, unsuspendUser, listSuspended }
