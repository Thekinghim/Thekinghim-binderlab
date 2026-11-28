/**
 * Flyttad till src/domain/price-simulation.ts (assistentens prissimulering använder samma
 * funktioner). Återexporteras här så att sidan och testerna kan importera som förut.
 */

export {
  currentPriceEconomics,
  perOrderSplit,
  salePriceEffect,
  splitWithPrice,
  type PerOrderSplit,
  type SalePriceEffect,
} from "@/domain/price-simulation";
