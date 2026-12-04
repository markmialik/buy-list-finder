/*
 * node-shim.js - lets tests/links.test.js run under Node.js as well as on a Mac.
 *
 * links.test.js was written for macOS JavaScriptCore (osascript), which gives it $.puts,
 * $.exit and $.NSString for reading a file. This file provides those same three things on
 * top of Node, then runs the test file unchanged. Nothing about the tests themselves moves.
 *
 * Usage: node tests/node-shim.js        (from anywhere; it finds the repo itself)
 * Exit status: 0 when every test passes, 1 when one fails.
 */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
const sandbox = {
  console,
  ObjC: { import: () => {} },          // the test asks for stdlib / stdio; nothing to do here
  $: {
    puts: (text) => console.log(String(text)),
    exit: (code) => { process.exitCode = code; throw { __exit: code }; },
    NSUTF8StringEncoding: 4,
    NSString: {
      // The test reads js/links.js by a path relative to the repo root.
      stringWithContentsOfFileEncodingError: (file) => {
        const full = path.join(root, String(file));
        return fs.existsSync(full) ? { js: fs.readFileSync(full, "utf8") } : null;
      },
    },
  },
};
sandbox.globalThis = sandbox;

try {
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "tests/links.test.js"), "utf8"),
                  sandbox, { filename: "links.test.js" });
} catch (err) {
  if (!err || err.__exit === undefined) { console.error(err); process.exitCode = 2; }
}
