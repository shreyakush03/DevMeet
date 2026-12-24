// Gmail ignores dots and anything from "+" in the local part, and googlemail.com is
// the same domain. Other providers may treat them as different addresses.
const GMAIL_DOMAINS = ["gmail.com", "googlemail.com"]

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const normalize = (email) => String(email).trim().toLowerCase()

// the local part of a Gmail address without tag and dots, or null for any other address
const getGmailName = (address) => {
    const at = address.lastIndexOf("@")
    if (at === -1 || !GMAIL_DOMAINS.includes(address.slice(at + 1))) {
        return null
    }
    // null when nothing is left, so that such addresses don't all share one key
    return address.slice(0, at).split("+")[0].replaceAll(".", "") || null
}

// one key per inbox
const getEmailKey = (email) => {
    const address = normalize(email)
    const name = getGmailName(address)
    return name ? name + "@gmail.com" : address
}

// matches every user with the same inbox, also those saved before emailKey existed
const getSameInboxFilter = (email) => {
    const address = normalize(email)
    const filters = [{ emailKey: getEmailKey(address) }, { emailId: address }]

    const name = getGmailName(address)
    if (name) {
        // the name has no dots, so each "\.*" has only one way to match
        const letters = Array.from(name, escapeRegex).join("\\.*")
        const domains = GMAIL_DOMAINS.map(escapeRegex).join("|")
        filters.push({ emailId: { $regex: `^\\.*${letters}\\.*(?:\\+[^@]*)?@(?:${domains})$` } })
    }

    return { $or: filters }
}

module.exports = { getEmailKey, getSameInboxFilter }
