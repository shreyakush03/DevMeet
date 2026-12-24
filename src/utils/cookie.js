// attributes of the auth cookie, shared by login and logout
const getCookieOptions = () => {
    const isProduction = process.env.NODE_ENV === "production";

    return {
        httpOnly: true,
        maxAge: 7 * 24 * 60 * 60 * 1000,
        secure: isProduction,
        sameSite: isProduction ? "none" : "lax"
    };
}

module.exports = { getCookieOptions }
