const fs=require('fs');const vm=require('vm');const html=fs.readFileSync('public/games.html','utf8');
const checks=[
 ['Play Games page exists',html.includes('UADS Play Games')],
 ['All twelve selected games are listed',['Draughts (Checkers)','Bubble Shooter','Vocabulary Builder','Synonym Challenge','Geography Quiz','French Learning Game','Oware (Mancala)','Data Detective','UADS Business Tycoon','Scam Detective','Daily UADS Challenge','Quiz Battle'].every(x=>html.includes(x))],
 ['Quiz game interaction exists',html.includes('function answer(')],
 ['Bubble game interaction exists',html.includes('function popBubble(')],
 ['Draughts board interaction exists',html.includes('function movePiece(')],
 ['Oware sowing interaction exists',html.includes('window.sowOware=function')],
 ['Scores persist locally',html.includes("localStorage.setItem('uadsGameScore'")]
];
const js=(html.match(/<script>([\s\S]*?)<\/script>/)||[])[1];
try{new vm.Script(js);checks.push(['Game JavaScript syntax is valid',true])}catch(e){checks.push(['Game JavaScript syntax is valid',false]);console.error(e.message)}
for(const [name,ok] of checks)console.log(`${ok?'PASS':'FAIL'} ${name}`);
if(checks.some(x=>!x[1]))process.exit(1);
console.log(`\n${checks.length}/${checks.length} Play Games checks passed.`);
