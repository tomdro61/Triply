const fs=require('fs'),vm=require('vm');
module.exports=(...files)=>{const src=['lib.js',...files].map(f=>fs.readFileSync(__dirname+'/'+f,'utf8')).join('\n');
const names=[...src.matchAll(/^  (?:const|function)\s+([A-Za-z_$][\w$]*)/gm)].map(m=>m[1]);
return vm.runInNewContext(src+';({'+[...new Set(names)].join(',')+'})',{});};
