import {describe,expect,it} from "vitest";
import {frontierHash,parsePublicContextFrontier,publicContextFirstPage,readPublicContextPage} from "./PublicContextFrontier.js";
const context="https://origin.example/context";
const author="https://origin.example/u/a";
const page=context+"/1", next=context+"/2";
describe("public context continuation scope",()=>{
  it("requires direct explicit collection identity and same-origin page links, never activity history",()=>{
    const doc={id:context,type:"OrderedCollection",first:page,attributedTo:author};
    expect(publicContextFirstPage(context,doc,author)).toBe(page);
    expect(publicContextFirstPage(context,{...doc,id:context+"/wrong"},author)).toBeNull();
    expect(publicContextFirstPage(context,{...doc,first:"https://foreign.example/1"},author)).toBeNull();
    expect(publicContextFirstPage(context,{...doc,attributedTo:"https://origin.example/u/b"},author)).toBeNull();
    expect(publicContextFirstPage(context,{...doc,collectionOf:"Activity"},author)).toBeNull();
  });
  it("binds the anchor digest to page identity, ordered IDs and continuation",()=>{
    const doc={id:page,type:"OrderedCollectionPage",partOf:context,orderedItems:["https://member.example/1","https://member.example/2"],next};
    const good=readPublicContextPage(context,page,doc);
    expect(good?.ids).toEqual(doc.orderedItems);
    expect(readPublicContextPage(context,page,{...doc,orderedItems:[...doc.orderedItems].reverse()})?.digest).not.toBe(good?.digest);
    expect(readPublicContextPage(context,page,{...doc,partOf:context+"/another"})).toBeNull();
    expect(readPublicContextPage(context,page,{...doc,next:"https://foreign.example/2"})).toBeNull();
    expect(readPublicContextPage(context,page,{...doc,orderedItems:[{type:"Add",id:"https://origin.example/add"}]})).toBeNull();
    expect(readPublicContextPage(context,page,{...doc,next:page})).toBeNull();
    const state={v:1,scope:frontierHash(context),headDigest:good!.digest,anchorPage:page,anchorDigest:good!.digest,nextPage:next,visited:[frontierHash(page)]};
    expect(parsePublicContextFrontier(JSON.stringify(state))).toEqual(state);
    expect(parsePublicContextFrontier(JSON.stringify({...state,visited:[frontierHash(next),frontierHash(page)]}))).toBeNull();
    expect(parsePublicContextFrontier(JSON.stringify({...state,nextPage:"https://foreign.example/2"}))).toBeNull();
    const partial={...state,pendingFirst:true,nextPage:page,visited:[]};
    expect(parsePublicContextFrontier(JSON.stringify(partial))).toEqual(partial);
    expect(parsePublicContextFrontier(JSON.stringify({...partial,nextPage:next}))).toBeNull();
    expect(parsePublicContextFrontier(JSON.stringify({...partial,pendingFirst:false}))).toBeNull();

  });
});
