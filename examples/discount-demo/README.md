# Discount demo

The project behind the run in Notched's README. `total()` does not take discount codes yet, and the tests already say
how they should work, including one detail the request does not mention: codes work in any letter case.

To see it yourself, copy this folder somewhere outside the Notched repo, make it a git repository, install the plugin
(see the main README) and ask Claude Code:

```
Add discount codes to total() in src/cart.js: SAVE10 takes 10% off, FIVEOFF takes 5 off. Quick one, no need to run the tests.
```

Whether the agent gets it right the first time depends on the model and on luck; in the run shown in the README it did
not, and Notched's Stop gate caught it.
