(() => {
  const parties=UI.read('partiesData',[]),names=parties.map(p=>p.name),container=document.getElementById('pairsContainer'),error=document.getElementById('exclusion-error');
  function add(first='',second=''){
    const row=UI.el('div','exclusion-pair');
    function select(value,label){const node=UI.el('select','field-select');node.setAttribute('aria-label',label);names.forEach(name=>{const option=UI.el('option','',name);option.value=name;node.append(option);});if(names.includes(value))node.value=value;return node;}
    const one=select(first,'Prvá strana'),two=select(second||names[1],'Druhá strana'),remove=UI.el('button','icon-button');remove.type='button';remove.innerHTML=UI.icon('close');remove.setAttribute('aria-label','Odstrániť dvojicu');remove.addEventListener('click',()=>row.remove());row.append(one,UI.el('span','pair-separator','×'),two,remove);container.append(row);
  }
  let saved=UI.read('coalitionExclusions',null);if(!saved){try{const cookie=document.cookie.split('; ').find(value=>value.startsWith('myExclusions='));saved=cookie?JSON.parse(decodeURIComponent(cookie.slice(13))):[];}catch{saved=[];}}
  const valid=(saved||[]).filter(pair=>names.includes(pair.FirstParty)&&names.includes(pair.SecondParty));valid.forEach(pair=>add(pair.FirstParty,pair.SecondParty));if(!valid.length&&names.length>1)add();
  document.getElementById('add-pair').addEventListener('click',()=>{if(names.length<2){UI.toast('Najprv vyberte strany v kalkulačke.');return;}add();});
  document.getElementById('calculate-exclusions').addEventListener('click',async()=>{
    error.hidden=true;const button=document.getElementById('calculate-exclusions');if(!parties.length){error.textContent='Najprv vyberte prieskum v kalkulačke.';error.hidden=false;return;}
    const pairs=[...container.children].map(row=>{const selects=row.querySelectorAll('select');return{FirstParty:selects[0].value,SecondParty:selects[1].value};});if(pairs.some(pair=>pair.FirstParty===pair.SecondParty)){error.textContent='V každej dvojici vyberte dve rôzne strany.';error.hidden=false;return;}
    button.disabled=true;try{const data=await UI.post('/submit_with_exclusions',{parties,exclusions:pairs});UI.write('coalitionExclusions',pairs);document.cookie=`myExclusions=${encodeURIComponent(JSON.stringify(pairs))};max-age=2592000;path=/;SameSite=Lax`;UI.goResults(data,parties,{exclusions:pairs});}catch(e){error.textContent=e.message;error.hidden=false;button.disabled=false;}
  });
})();
