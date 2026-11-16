// 未接入阶段必须失败，防止将空命令误认为验收通过。
console.error(`Test stage ${process.argv[2]} has not been implemented.`);
process.exitCode = 1;
