(() => {
  let parties=[],polls=[],sequence=0,revision=0,pending,controller;
  const controls=document.getElementById('sliders'),output=document.getElementById('combinations-list'),picker=document.getElementById('model-poll'),reset=document.getElementById('loadCSV'),add=document.getElementById('addSlider'),error=document.getElementById('model-error');
  const tabs=document.getElementById('agency-tabs'),unavailable=document.getElementById('model-unavailable');
  const edited=()=>{document.getElementById('model-edited').hidden=false;};
  function calculate(){
    const qualifying=parties.filter(p=>p.percent>=(p.coalition?7:5)),votes=qualifying.reduce((sum,p)=>sum+p.percent,0),quotient=votes/151;
    parties.forEach(p=>{p.seats=0;});if(votes){qualifying.forEach(p=>{p.seats=Math.floor(p.percent/quotient);p.remainder=p.percent%quotient;});let remaining=150-qualifying.reduce((sum,p)=>sum+p.seats,0);const order=[...qualifying].sort((a,b)=>b.remainder-a.remainder);for(let i=0;remaining>0;remaining--,i++)order[i%order.length].seats++;while(remaining<0){const p=[...qualifying].filter(p=>p.seats>0).sort((a,b)=>a.remainder-b.remainder)[0];p.seats--;remaining++;}}
    document.getElementById('total').textContent=parties.reduce((sum,p)=>sum+p.percent,0).toFixed(1);parties.forEach(p=>{document.getElementById(`mandates-${p.id}`).textContent=`${p.seats} mandátov`;});UI.chart(document.getElementById('model-chart'),parties);
    const filters=document.getElementById('model-filters');filters.replaceChildren();parties.filter(p=>p.seats).forEach(p=>{const label=UI.el('label'),input=UI.el('input');input.type='checkbox';input.checked=p.included;input.addEventListener('change',()=>{p.included=input.checked;combinations();});label.append(input,document.createTextNode(p.name));filters.append(label);});combinations();
  }
  function combinations(){clearTimeout(pending);controller?.abort();const ticket=++revision;pending=setTimeout(()=>fetchCombinations(ticket),100);}
  async function fetchCombinations(ticket){controller=new AbortController();try{const data=await UI.post('/submit',{parties:parties.filter(p=>p.seats&&p.included).map(p=>({name:p.name,seats:p.seats,color:p.color}))},{signal:controller.signal});if(ticket!==revision)return;output.replaceChildren(...data.map(value=>UI.combinationCard(value)));if(!data.length)output.append(UI.el('p','empty-state','Z dostupných strán zatiaľ nevzniká parlamentná väčšina.'));}catch(e){if(ticket===revision&&e.name!=='AbortError')output.replaceChildren(UI.el('p','empty-state',e.message));}}
  function render(){controls.replaceChildren();parties.forEach(p=>{
    const row=UI.el('div','model-row'),top=UI.el('div','model-row-top'),name=UI.el('input'),number=UI.el('input'),numeric=UI.el('label','model-number'),range=UI.el('input'),bottom=UI.el('div','model-row-bottom'),coalition=UI.el('input'),coalitionLabel=UI.el('label'),mandates=UI.el('span','model-mandates'),remove=UI.el('button','icon-button');
    name.type='text';name.value=p.name;name.setAttribute('aria-label','Názov strany');number.type='number';number.value=p.percent;number.min=0;number.max=100;number.step=.1;number.setAttribute('aria-label',`Preferencie ${p.name} v percentách`);range.type='range';range.min=0;range.max=100;range.step=.1;range.value=p.percent;range.setAttribute('aria-label',`Upraviť preferencie ${p.name}`);coalition.type='checkbox';coalition.checked=p.coalition;mandates.id=`mandates-${p.id}`;remove.type='button';remove.innerHTML=UI.icon('close');remove.setAttribute('aria-label',`Odstrániť ${p.name}`);
    const change=value=>{edited();p.percent=Math.round(Math.max(0,Math.min(100,Number(value)||0))*10)/10;const others=parties.filter(other=>other.id!==p.id),otherTotal=others.reduce((sum,other)=>sum+other.percent,0);if(otherTotal+p.percent>100&&otherTotal){let available=Math.round((100-p.percent)*10);others.forEach((other,i)=>{const units=i===others.length-1?available:Math.min(available,Math.round(other.percent/otherTotal*(100-p.percent)*10));other.percent=units/10;available-=units;document.getElementById(`range-${other.id}`).value=other.percent;document.getElementById(`percent-${other.id}`).value=other.percent;});}number.value=p.percent;range.value=p.percent;calculate();};
    range.id=`range-${p.id}`;number.id=`percent-${p.id}`;range.addEventListener('input',()=>change(range.value));number.addEventListener('input',()=>change(number.value));name.addEventListener('input',()=>{edited();p.name=name.value.trim()||'Nová strana';calculate();});coalition.addEventListener('change',()=>{edited();p.coalition=coalition.checked;calculate();});remove.addEventListener('click',()=>{edited();parties=parties.filter(other=>other.id!==p.id);render();});numeric.append(number,document.createTextNode('%'));top.append(UI.swatch(p.color),name,numeric,remove);coalitionLabel.append(coalition,document.createTextNode('Koalícia · kvórum 7 %'));bottom.append(coalitionLabel,mandates);row.append(top,range,bottom);if(p.measured===false)row.append(UI.el('p','model-unmeasured','Bez uvedeného percenta · na vlastné skúšanie'));controls.append(row);
  });calculate();}
  function applyPoll(){
    const poll=polls.find(p=>p.id===picker.value);if(!poll)return;
    clearTimeout(pending);controller?.abort();++revision;
    tabs.querySelectorAll('button').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.agency===poll.agency)));
    const available=poll.available!==false;
    reset.disabled=!available;add.disabled=!available;unavailable.hidden=available;
    unavailable.textContent=available?'':`Pre prieskum ${poll.agency} z ${poll.published_on.split('-').reverse().join('.')} zatiaľ nie sú dostupné overené percentá. Vyberte iný prieskum.`;
    parties=poll.parties.map(p=>({...p,id:++sequence,included:true,seats:0}));
    document.getElementById('model-edited').hidden=true;
    const source=document.getElementById('model-source');source.replaceChildren(document.createTextNode(`Základ: ${poll.agency} · ${poll.published_on.split('-').reverse().join('.')}`));
    if(poll.source?.url){const link=UI.el('a','',poll.source.publisher);link.href=poll.source.url;link.target='_blank';link.rel='noopener noreferrer';source.append(document.createTextNode(' · '),link);}
    if(available)render();
    else{controls.replaceChildren();output.replaceChildren();document.getElementById('model-filters').replaceChildren();document.getElementById('model-chart').replaceChildren();document.getElementById('total').textContent='0.0';}
  }
  async function load(){
    reset.disabled=true;error.hidden=true;
    try{
      const response=await fetch('/api/model-polls',{cache:'no-store'});if(!response.ok)throw new Error('Prieskumy sa nepodarilo načítať. Skúste to znova.');
      const data=await response.json();if(!data.polls?.length)throw new Error('Zatiaľ nie sú dostupné percentá prieskumov.');polls=data.polls;
      picker.replaceChildren(...polls.map(p=>{const option=UI.el('option','',`${p.agency} - ${p.published_on.split('-').reverse().join('.')}`);option.value=p.id;return option;}));
      tabs.replaceChildren();
      ['NMS','IPSOS','AKO','Focus'].forEach(agency=>{
        const poll=polls.find(p=>p.agency===agency);if(!poll)return;
        const button=UI.el('button','agency-tab',agency);button.type='button';button.dataset.agency=agency;
        button.addEventListener('click',()=>{picker.value=poll.id;applyPoll();});tabs.append(button);
      });
      try{const selected=localStorage.getItem('selectedOption'),poll=polls.find(p=>`${p.agency} - ${p.published_on.split('-').reverse().join('.')}`===selected);if(poll)picker.value=poll.id;}catch{/* Storage may be unavailable. Start with the latest poll. */}
      picker.disabled=false;reset.innerHTML=`${UI.icon('reset')}Reset`;applyPoll();
    }catch(e){error.textContent=e.message;error.hidden=false;reset.textContent='Skúsiť znova';}
    finally{if(!polls.length)reset.disabled=false;}
  }
  picker.addEventListener('change',applyPoll);
  reset.addEventListener('click',()=>polls.length?applyPoll():load());
  add.addEventListener('click',()=>{edited();parties.push({id:++sequence,name:'Nová strana',percent:0,color:'#7b89a5',coalition:false,included:true,seats:0});render();});load();
})();
