// The reports users have sent: "npm run reports" lists the open ones, and
// "npm run reports -- --close <id>" closes one. It only reads and closes reports,
// so it may run against any database
const mongoose = require("mongoose")
const User = require("../src/models/user")
const Report = require("../src/models/report")

// users write the details: escape codes and the like must not reach the terminal
const clean = (text) => String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")

// expects an open connection. The open reports, oldest first, without any email address
const listReports = async () => {
    const reports = await Report.find({ status: "open" }).sort({ createdAt: 1, _id: 1 }).lean()
    const userIds = reports.flatMap((report) => [report.reporterId, report.reportedId])
    const users = await User.find({ _id: { $in: userIds } }).select("username").lean()
    const usernames = new Map(users.map((user) => [String(user._id), user.username || "(no username)"]))

    const openAgainst = new Map()
    for (const { reportedId } of reports) {
        openAgainst.set(String(reportedId), (openAgainst.get(String(reportedId)) || 0) + 1)
    }
    const describe = (id) => `${clean(usernames.get(String(id)) || "(deleted account)")} ${id}`

    return reports.map((report) => [
        `Report ${report._id}`,
        `  Date:     ${report.createdAt.toISOString()}`,
        `  Reason:   ${clean(report.reason)}`,
        `  Details:  ${clean(report.details || "-")}`,
        `  Reporter: ${describe(report.reporterId)}`,
        `  Reported: ${describe(report.reportedId)}`,
        `  Open reports against this person: ${openAgainst.get(String(report.reportedId))}`
    ].join("\n"))
}

// false when there is no open report with this id
const closeReport = async (id) => {
    if (!/^[0-9a-f]{24}$/i.test(id)) {
        return false
    }
    const { modifiedCount } = await Report.updateOne({ _id: id, status: "open" }, { status: "closed" })
    return modifiedCount === 1
}

const main = async () => {
    require("dotenv").config({ quiet: true })

    const [option, id, ...rest] = process.argv.slice(2)
    if (option !== undefined && (option !== "--close" || id === undefined || rest.length)) {
        console.error("Usage: npm run reports [-- --close <id>]")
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
        if (option === "--close") {
            if (await closeReport(id)) {
                console.log("Report closed")
            } else {
                console.error("No open report with that id")
                process.exitCode = 1
            }
        } else {
            const reports = await listReports()
            console.log(reports.length ? reports.join("\n\n") : "No open reports")
            if (reports.length) {
                console.log("\nTo suspend an account: npm run suspend -- <username or user id>")
            }
        }
    } catch (err) {
        // the name only: connection errors can quote the URI
        console.error("Reading reports failed: " + err.name)
        process.exitCode = 1
    } finally {
        await mongoose.disconnect()
    }
}

if (require.main === module) {
    main()
}

module.exports = { clean, listReports, closeReport }
