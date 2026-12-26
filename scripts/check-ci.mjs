let results;
try {
  results = JSON.parse(process.env.CI_JOB_RESULTS ?? "null");
} catch {
  console.error("CI gate failed: CI_JOB_RESULTS is not valid JSON.");
  process.exit(1);
}
const required = ["test", "unix-host"];
if (!results || required.some(name => results[name]?.result !== "success") ||
  Object.values(results).some(job => job?.result !== "success")) {
  console.error("CI gate failed: every required job must report success.");
  process.exitCode = 1;
} else {
  console.log("All required CI jobs passed.");
}
