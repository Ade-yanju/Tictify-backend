import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import dotenv from "dotenv";
import User from "../models/User.js";

dotenv.config();

async function seedAdmin() {
  await mongoose.connect(process.env.MONGO_URI);

  const exists = await User.findOne({ role: "admin" });
  if (exists) {
    console.log("Admin already exists");
    process.exit();
  }

  /* No built-in password: a default one in the code is public to anyone
     who can read the repository. Run with
       ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=... node src/scripts/seedAdmin.js */
  const email = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || "");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error("Set ADMIN_EMAIL to the admin's real email address.");
    process.exit(1);
  }
  if (password.length < 14 || password === "Admin@123") {
    console.error("Set ADMIN_PASSWORD to a unique password of at least 14 characters.");
    process.exit(1);
  }

  const passwordHash = await bcrypt.hash(password, 12);

  await User.create({
    name: "System Admin",
    email,
    passwordHash,
    role: "admin",
  });

  console.log("Admin seeded successfully");
  process.exit();
}

seedAdmin();
