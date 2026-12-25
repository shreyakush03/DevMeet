const User = require("../models/user");
const jwt = require("jsonwebtoken")

const UserAuth = async (req, res, next) => {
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
module.exports = {
    UserAuth,
}