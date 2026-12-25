const mongoose = require("mongoose");
const validator = require("validator")
const jwt = require("jsonwebtoken")
const bcrypt = require("bcrypt")
const { getEmailKey } = require("../utils/emailKey")
const { getUsernameError } = require("../utils/username")

const UserSchema = mongoose.Schema(
    {
        firstName: {
            type: String,
            required: true,
            minlength:1,
            maxlength:30,
        },
        lastName: {
            type: String
        },
        // unique. Missing on users created before usernames existed
        username: {
            type: String,
            lowercase: true,
            trim: true,
            validate(value){
                const error = value !== null && getUsernameError(value)
                if (error) {
                    throw new Error(error)
                }
            }
        },
        emailId: {
            type: String,
            required: true,
            lowercase: true,
            trim: true,
            validate(value){
                if(!validator.isEmail(value)){
                    throw new Error("Invalid Email " + value)
                }
            }
        },
        // one per inbox. Missing on users created before this field existed
        emailKey: {
            type: String
        },
        // no default: users created before verification existed lack it and stay usable.
        // Only false means unverified
        emailVerified: {
            type: Boolean
        },
        verifyTokenHash: {
            type: String
        },
        verifyTokenExpires: {
            type: Date
        },
        verifyEmailSentAt: {
            type: Date
        },
        // of the "forgot password" link
        resetTokenHash: {
            type: String
        },
        resetTokenExpires: {
            type: Date
        },
        resetEmailSentAt: {
            type: Date
        },
        // Google's id of the user (the "sub" claim), for those who use Google login
        googleId: {
            type: String
        },
        // goes up when the sessions issued before must end. Missing counts as 0
        sessionVersion: {
            type: Number
        },
        // set by scripts/suspend.js only. Missing means not suspended
        suspendedAt: {
            type: Date
        },
        password: {
            type: String,
            // Google users have none until they set one
            required: function () {
                return !this.googleId
            },
            validate(value){
                if(!validator.isStrongPassword(value)){
                    throw new Error("Enter strong password")
                }
            }
        },
        age: {
            type: Number
        },
        gender: {
            type: String,
            enum :{
                values:["male","female","others"],
                message:`{VALUE} not a gender`
            },
            validate(value) {
                if (!["male", "female", "others"].includes(value)) {
                    throw new Error("Gender data is in valid")
                }
            }
        },
        about: {
            type: String,
            default: "Hey! hope you're doing well "
        },
        photoUrl: {
            type: String,
        },
        skills: {
            type: [String]
        },
        // anyone can see the projects of a public account, otherwise only connections can
        isPublic: {
            type: Boolean,
            default: false
        }
    },
    {
        timestamps: true,
        toJSON: {
            // never send the password hash or internal fields to the client
            transform(doc, ret) {
                // only known when the hash was loaded, so never for other people's data
                if (doc.isSelected("password")) {
                    ret.hasPassword = Boolean(doc.password);
                }
                delete ret.password;
                delete ret.sessionVersion;
                delete ret.suspendedAt;
                delete ret.emailKey;
                delete ret.googleId;
                delete ret.verifyTokenHash;
                delete ret.verifyTokenExpires;
                delete ret.verifyEmailSentAt;
                delete ret.resetTokenHash;
                delete ret.resetTokenExpires;
                delete ret.resetEmailSentAt;
                return ret;
            }
        }
    }
);

UserSchema.index({firstName:1});
UserSchema.index({gender:1})
UserSchema.index({isPublic:1}, {partialFilterExpression: {isPublic: true}})
// partial, so that users without a username don't collide
UserSchema.index({username:1}, {unique: true, partialFilterExpression: {username: {$type: "string"}}})
// only documents with a key are indexed, so older duplicate accounts don't stop the build
UserSchema.index({emailKey:1}, {unique: true, partialFilterExpression: {emailKey: {$type: "string"}}})
UserSchema.index({googleId:1}, {unique: true, partialFilterExpression: {googleId: {$type: "string"}}})
// for login. Includes _id so that it can't conflict with the unique emailId_1 index
// that existing databases may still have
UserSchema.index({emailId:1, _id:1})

// only accounts waiting for verification have a token
UserSchema.index({verifyTokenHash:1}, {partialFilterExpression: {verifyTokenHash: {$type: "string"}}})

// only accounts that asked for a password reset have one
UserSchema.index({resetTokenHash:1}, {partialFilterExpression: {resetTokenHash: {$type: "string"}}})

// only for new users: older accounts that share an inbox must stay editable
UserSchema.pre("validate", function () {
    if (this.isNew && typeof this.emailId === "string") {
        this.emailKey = getEmailKey(this.emailId)
    }
})

UserSchema.methods.getJWT = async function(){
   
    const user = this;
    const token = await jwt.sign({_id: user._id, sessionVersion: user.sessionVersion || 0}, process.env.JWT_SECRET, { expiresIn: "7d" })
    return token;
}
UserSchema.methods.validatePassword = async function(passwordInputByUser){
    const user = this;
    const passwordHash = user.password
    // bcrypt throws without a hash
    if (!passwordHash) {
        return false
    }

    const isPasswordValid = await bcrypt.compare(passwordInputByUser, passwordHash)

    return isPasswordValid;

}

module.exports = mongoose.model("User", UserSchema)
