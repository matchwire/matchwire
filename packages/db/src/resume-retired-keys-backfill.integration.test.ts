import { profileUpgrade } from "./testing/initial-schema";

profileUpgrade(
  209,
  "keeps annual salary and side-job intent without rewriting prior salary units",
  { desiredSalary: { unit: "MONTH", value: 100 }, mobility: "open_to_side_job" },
  { desiredSalaries: [{ unit: "YEAR", value: 1200 }], sideJobDesire: "open" },
);
