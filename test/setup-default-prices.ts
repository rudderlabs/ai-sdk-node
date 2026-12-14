import { setDefaultPrices } from '../src/core/pricing.ts';

// Tests never depend on the shipped list prices, which change monthly; those that need defaults set their own.
setDefaultPrices([]);
