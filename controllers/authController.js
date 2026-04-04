const { createTokenForUser } = require("../services/authentication");

exports.loginSuccess = (req, res) => {
  if (req.user) {
    const token = createTokenForUser(req.user);
    res.cookie("auth_token", token, {
      httpOnly: true, // Prevents client-side JS from accessing the cookie
      secure: process.env.NODE_ENV === "production", // Send only over HTTPS in production
      sameSite: "strict", // Mitigates CSRF attacks
      maxAge: 60 * 60 * 1000, // 1 hour in milliseconds to match token expiration
      path: "/",
    });
    res.status(200).json({
      success: true,
      message: "User successfully authenticated",
      user: req.user,
      token,
    });
  } else {
    res.status(401).json({ success: false, message: "User not authenticated" });
  }
};

exports.logout = (req, res) => {
  const clearAuthCookies = () => {
    res.clearCookie("auth_token", { path: "/" });
    res.clearCookie("token", { path: "/" });
  };

  if (typeof req.logout === "function") {
    req.logout((err) => {
      clearAuthCookies();
      if (err) {
        return res
          .status(500)
          .json({ success: false, message: "Logout failed" });
      }
      if (req.session) {
        req.session.destroy(() => {
          return res
            .status(200)
            .json({ success: true, message: "User logged out" });
        });
      } else {
        return res
          .status(200)
          .json({ success: true, message: "User logged out" });
      }
    });
  } else {
    clearAuthCookies();
    if (req.session) {
      req.session.destroy(() => {
        return res
          .status(200)
          .json({ success: true, message: "User logged out" });
      });
    } else {
      return res
        .status(200)
        .json({ success: true, message: "User logged out" });
    }
  }
};
