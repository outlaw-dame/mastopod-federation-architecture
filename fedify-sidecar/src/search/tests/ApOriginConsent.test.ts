import { describe,expect,it } from 'vitest';
import { evaluateApOriginConsent, matchesApOriginConsent } from '../service/ApOriginConsent.js';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import { AS_PUBLIC } from '../../utils/searchConsent.js';
const actorUri='https://origin.example/users/alice',objectUri='https://origin.example/notes/1';
const identity={actorUri,objectUri};
const actor={id:actorUri,type:'Person',indexable:true};
const post={id:objectUri,type:'Note',attributedTo:actorUri,to:[AS_PUBLIC],content:'Synthetic'};
const evaluate=(object:unknown,a:unknown=actor)=>evaluateApOriginConsent(identity,object,a,'verified-complete');
describe('verified AP origin search consent candidate',()=>{
  it('uses current exact actor and object with explicit public consent',()=>{
    const allowed=evaluate(post);
    expect(allowed?.decision).toBe('allow');
    expect(evaluate({...post,content:'New'})?.digest).not.toBe(allowed?.digest);
    expect(evaluate({...post,to:[],cc:[AS_PUBLIC]})?.decision).toBe('deny');
    expect(evaluate({...post,to:[actorUri]})?.decision).toBe('deny');
    expect(evaluate({...post,to:[]})?.decision).toBe('deny');
  });
  it('honors current FEP-268d object precedence over account fallback',()=>{
    const explicit={...post,searchableBy:[AS_PUBLIC]};
    expect(evaluate(explicit,{...actor,indexable:false})?.decision).toBe('allow');
    expect(evaluate(explicit,{...actor,searchableBy:[actorUri+'/followers']})?.decision).toBe('allow');
    // Actor discovery affects separate account/relay policy, not this full-text decision.
    expect(evaluate(explicit,{...actor,discoverable:false})?.decision).toBe('allow');
    expect(evaluate(post,{...actor,indexable:false})?.decision).toBe('deny');
    expect(evaluate(post,{...actor,searchableBy:[actorUri+'/followers']})?.decision).toBe('deny');
    expect(evaluate(post,{id:actorUri,type:'Person',searchableBy:[AS_PUBLIC]})?.decision).toBe('allow');
    expect(evaluate({...post,searchableBy:[actorUri]})?.decision).toBe('deny');
    for(const optedOut of [{...actor,summary:'#noindex'},{...actor,noindex:true}])
      expect(evaluate(explicit,optedOut)?.decision).toBe('deny');
    expect(evaluate({...explicit,content:'#NoIndex'})?.decision).toBe('deny');
  });
  it('supports every incumbent AP content projection kind',()=>{
    expect([...ApSearchProjector.ANNOUNCE_OBJECT_TYPES].sort()).toEqual(['Article','Audio','Note','Page','Video']);
    for(const type of ApSearchProjector.ANNOUNCE_OBJECT_TYPES)
      expect(evaluate({...post,type})?.decision).toBe('allow');
    expect(()=>evaluate({...post,type:'Person'})).toThrow();
  });
  it('does not turn unavailable, partial or unresolved policy evidence into a sticky denial',()=>{
    expect(evaluateApOriginConsent(identity,post,actor,'unavailable')).toBeNull();
    expect(evaluateApOriginConsent(identity,null,null,'unavailable')).toBeNull();
    expect(evaluate(post,{id:actorUri,type:'Person'})).toBeNull();
    expect(evaluate({...post,to:undefined})).toBeNull();
    expect(evaluate({...post,to:{unrecognized:true}})).toBeNull();
    const allowed=evaluate(post)!;
    expect(matchesApOriginConsent({...allowed,generation:'1'},null)).toBe(false);
  });
  it('refuses conflicting or unrelated authority rather than inferring withdrawal',()=>{
    for(const bad of [null,{...post,type:['Note']},{...post,id:'https://origin.example/notes/other'},{...post,attributedTo:[actorUri,'https://origin.example/users/bob']}])
      expect(()=>evaluate(bad)).toThrow();
    expect(()=>evaluate(post,{...actor,type:['Person']})).toThrow();
    expect(()=>evaluate(post,{...actor,id:'https://origin.example/users/bob'})).toThrow();
    expect(()=>evaluate(post,null)).toThrow();
    expect(()=>evaluateApOriginConsent({...identity,objectUri:'https://other.example/notes/1'},post,actor,'verified-complete')).toThrow();
    expect(()=>evaluate({id:objectUri,type:'Tombstone'})).toThrow();
    expect(evaluate({id:objectUri,type:'Tombstone',attributedTo:actorUri})?.decision).toBe('deny');
  });
});
