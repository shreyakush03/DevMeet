const { OAuth2Client } = require("google-auth-library")

// reused, because it caches Google's public certificates
const client = new OAuth2Client()

// checks signature, issuer, expiry and audience, and returns the claims.
// The thrown messages can contain the token, so they must not be logged
const verifyGoogleToken = async (credential, audience) => {
    const ticket = await client.verifyIdToken({ idToken: credential, audience })
    return ticket.getPayload()
}

module.exports = { verifyGoogleToken }
