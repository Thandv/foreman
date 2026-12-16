# Fresh-reader walkthroughs

A fresh-reader walkthrough is a newcomer-style pass over the docs: someone who has not worked on Foreman
installs it, runs it and makes a small change using only the README and what it links to. Each stumble is
written down as a doc defect and fixed with the smallest edit.

## How to run one

1. Make a scratch clone of the repository in a new, empty directory. Do not use your working checkout.
2. Point Foreman at a scratch home: `export FOREMAN_HOME=<new empty directory>`.
3. Keep everything on this machine: `export FOREMAN_LOCAL_ONLY=1`.
4. Follow the README from the top, in order, and run only what the docs say. Note every point where you
   had to guess, scroll past something or leave the page to continue.
5. Record the verdict (could a newcomer install, run and change it?), the time taken and the defects.
6. Delete the scratch clone and home.

## Log

- 2026-12-16: verdict yes; about 16 min; 10 defects found, all fixed in this change.
