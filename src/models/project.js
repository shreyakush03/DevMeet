const mongoose = require("mongoose")
const validator = require("validator")

const MAX_TECH = 10
const MAX_TECH_LENGTH = 30

// http(s) only: these become links, and a javascript: address would run in the reader's page
const link = {
    type: String,
    maxlength: 500,
    // an empty string removes the link
    set: (value) => typeof value === "string" ? value.trim() || undefined : value,
    validate: {
        validator: (value) => value === null || validator.isURL(value, { protocols: ["http", "https"], require_protocol: true }),
        message: "Links must be full http:// or https:// addresses"
    }
}

const projectSchema = new mongoose.Schema({
    ownerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    title: {
        type: String,
        required: true,
        trim: true,
        maxlength: 80
    },
    description: {
        type: String,
        required: true,
        trim: true,
        maxlength: 1000
    },
    techStack: {
        type: [{ type: String, trim: true, minlength: 1, maxlength: MAX_TECH_LENGTH }],
        validate: {
            validator: (value) => value.length <= MAX_TECH,
            message: "A project can list up to " + MAX_TECH + " technologies"
        }
    },
    repoUrl: link,
    liveUrl: link
},
    {
        timestamps: true
    });

// an owner's projects, newest first
projectSchema.index({ ownerId: 1, _id: -1 })

module.exports = mongoose.model("Project", projectSchema);
