Fix `parsePort` so it accepts valid integer ports from 1 through 65535, rejects blank strings, decimals, signs, non-numeric text, zero and out-of-range values, and returns a number for valid input.
