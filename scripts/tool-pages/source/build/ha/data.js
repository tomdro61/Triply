const D=require('path').join(__dirname,'..','..','data')+'/';
const X=require(D+'airport-extras-2.json'), A=require(D+'airports.json');
const byCode=Object.fromEntries(A.map(a=>[a.code,a]));
exports.p1=()=>X.map(x=>{const a=byCode[x.code];return {code:x.code,name:x.name,checked:x.checked,pchecked:a.checked,url:a.url,distanceFromCity:x.distanceFromCity??null,keyDistances:x.keyDistances??null,
  lots:(a.lots||[]).map(l=>({name:l.name,dailyRate:l.dailyRate,distance:l.distance,shuttle:l.shuttle,minStay:l.minStay,shuttleSuspended:l.shuttleSuspended}))};});
exports.p2=()=>X.map(x=>{const a=byCode[x.code];return {code:x.code,name:x.name,checked:x.checked,url:a.url,nLots:(a.lots||[]).length,wifi:x.wifi??null,lounges:x.lounges??null,luggageStorage:x.luggageStorage??null,petFacilities:x.petFacilities??null};});
