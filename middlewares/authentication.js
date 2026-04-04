const jwt = require("jsonwebtoken");
require("dotenv").config();

const isAuthenticated = (req, res, next) => {
  const authHeader = req.headers.authorization || "";
  const headerToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7)
    : authHeader;
  const cookieToken = req.cookies?.auth_token || req.cookies?.token || null;
  const token = headerToken || cookieToken;

  if (!token) {
    return res
      .status(401)
      .json({ error: "You must be signed in to access this resource." });
  }
  try {
    const secret = process.env.JWT_SECRET || process.env.jwtsecretkey;
    const payload = jwt.verify(token, secret);
    req.user = payload;
    next();
  } catch (err) {
    return res
      .status(401)
      .json({ error: "Invalid token, please sign in again." });
  }
};

module.exports = isAuthenticated;
