const express = require("express")
const authRouter = express.Router();
const User = require("../models/user")
const {ValidateSignupData} = require("../utils/validation")
const bcrypt = require("bcrypt")
const { getCookieOptions } = require("../utils/cookie")

const DUPLICATE_USER_MESSAGE = "ERROR : An account with this emailId already exists"

authRouter.post("/signup", async (req, res) => {
    try {
        //  validation of data 
        ValidateSignupData(req);

        // encrypting the passsword
        const { firstName, lastName, emailId, password } = req.body;
        if (await User.exists({ emailId: emailId.toLowerCase() })) {
            return res.status(400).send(DUPLICATE_USER_MESSAGE)
        }
        const passwordHash = await bcrypt.hash(password, 10);

        // creating a new instance of the User model
        const user = new User({
            firstName,
            lastName,
            emailId,
            password: passwordHash,
        })
        await user.save();
        res.send("data added successfully")
    } catch (err) {
        // unique index violation: two signups with the same email at once
        if (err.code === 11000) {
            return res.status(400).send(DUPLICATE_USER_MESSAGE)
        }
        res.status(400).send("ERROR : " + err.message)
    }
});
  
authRouter.post("/login", async (req, res) => {
    try {
        const { emailId, password } = req.body || {};
        // only plain strings, so that query operators can't be injected
        if (typeof emailId !== "string" || typeof password !== "string") {
            throw new Error("Invalid credentials")
        }
        const user = await User.findOne({ emailId: emailId.trim().toLowerCase() })

        if (!user) {
            throw new Error("Invalid credentials")
        }
        const isPasswordValid = await user.validatePassword(password)

        if (isPasswordValid) {
            //   create a jwt token, pass the data which you want to hide along with that add a secret key
            const token = await user.getJWT();
            // Add the token to the cookie and send back the response to the user
            res.cookie("token", token, getCookieOptions())

            res.send(user)
        } else {
            throw new Error("Invalid credentials")
        }
    }
    catch (err) {
        res.status(404).send("Error : " + err.message)
    }
})

authRouter.post("/logout", async (req,res)=>{
    res.clearCookie("token", getCookieOptions());
    res.send("You have been logout successfully")
})


module.exports = authRouter;

