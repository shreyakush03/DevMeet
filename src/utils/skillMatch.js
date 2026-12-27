const { escapeRegex } = require("./feedFilter")

// far above any real skill name, and well within what MongoDB accepts as a pattern
const MAX_MATCHED_LENGTH = 1000

// one pattern for each different skill, matching the whole name literally. The database and
// sharedSkills both use these, so that the order and the answer agree
const getSkillPatterns = (skills) => {
    const names = (skills || [])
        .map((skill) => String(skill ?? "").trim().toLowerCase())
        .filter((name) => name && name.length <= MAX_MATCHED_LENGTH)
    return [...new Set(names)].map((name) => "^" + escapeRegex(name) + "$")
}

// an aggregation expression: how many of the patterns a user's skills match
const countSharedSkills = (patterns) => ({
    $size: {
        $filter: {
            // user text, so never to be read as a field name or an operator
            input: { $literal: patterns },
            as: "pattern",
            cond: {
                $anyElementTrue: [{
                    $map: {
                        // old documents may lack skills or hold null
                        input: { $ifNull: ["$skills", []] },
                        as: "skill",
                        in: { $regexMatch: { input: { $trim: { input: "$$skill" } }, regex: "$$pattern", options: "i" } }
                    }
                }]
            }
        }
    }
})

// the skills that match, in their owner's spelling and order, each once
const getSharedSkills = (patterns, skills) => {
    const left = patterns.map((pattern) => new RegExp(pattern, "iu"))
    return (skills || []).filter((skill) => {
        const found = left.findIndex((regex) => regex.test(String(skill ?? "").trim()))
        if (found === -1) {
            return false
        }
        left.splice(found, 1)
        return true
    })
}

module.exports = { getSkillPatterns, countSharedSkills, getSharedSkills }
