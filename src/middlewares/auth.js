const User = require("../models/user");
const jwt = require("jsonwebtoken")
const { getAgeRefusal } = require("../utils/age")
const { ACCOUNT_SUSPENDED } = require("../utils/visibility")

const authenticate = async (req, res, next) => {
    try {
        const { token } = req.cookies;
        if (!token) {
            return res.status(401).send("Please login ")
            // throw new Error("You need to login!!!!!")
        }
        let decodeData;
        try {
            decodeData = jwt.verify(token, process.env.JWT_SECRET)
        } catch (err) {
            return res.status(401).send("Error : " + err.message)
        }

        const { _id } = decodeData;

        const user = await User.findById(_id)
        if (!user) {
            return res.status(401).send("Error : User not found")
        }
        // before the session check, so that a client with an old cookie learns why
        if (user.suspendedAt) {
            return res.status(401).json(ACCOUNT_SUSPENDED)
        }
        // tokens issued before the password changed no longer count
        if ((decodeData.sessionVersion || 0) !== (user.sessionVersion || 0)) {
            return res.status(401).send("Error : invalid token")
        }
        req.user = user;
        next();
    }
    catch (err) {
        res.status(400).send("Error : " + err.message)
    }
}
// only adults get further
const requireAdult = (req, res, next) => {
    const refusal = getAgeRefusal(req.user.age)
    if (refusal) {
        return res.status(403).json(refusal)
    }
    next()
}

// for every route that needs a login, so that none can forget the age check
const UserAuth = [authenticate, requireAdult]

module.exports = {
    UserAuth,
    // only where users without an adult age must get in: their own profile and password
    UserAuthAnyAge: authenticate,
}