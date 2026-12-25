const validator = require("validator")
const { getUsernameError } = require("./username")
const { getAgeError } = require("./age")

const ValidateSignupData = (req) => {
   const { firstName, lastName, emailId, password, username, age } = req.body;
   if (!firstName || !lastName) {
      throw new Error("Enter valid name");
   }
   else if (!validator.isEmail(emailId)) {
      throw new Error("Enter valid emailId");
   }
   else if (!validator.isStrongPassword(password)) {
      throw new Error("Password is invalid");
   }
   const usernameError = getUsernameError(username);
   if (usernameError) {
      throw new Error(usernameError);
   }
   const ageError = getAgeError(age);
   if (ageError) {
      throw new Error(ageError);
   }
}

const ValidateEditProfileData = (req) => {
   const allowedEditFields = ["firstName", "lastName", "username", "age", "gender", "about", "skills", "photoUrl", "isPublic"]

   if (!req.body) {
      return false;
   }

   const isEditAllowed = Object.keys(req.body).every(field => 
      allowedEditFields.includes(field));

   return isEditAllowed;
}

module.exports = { ValidateSignupData, ValidateEditProfileData }


