# Seeds a real public conversation on the Mastodon fixture for the live
# conversation backfill proof. Run with `bin/rails runner`; settings come
# from the environment:
#   THREAD_MARKER      unique text for this run
#   THREAD_PHASE       "1" (Mastodon posts) or "2" (after the Akkoma reply)
#   THREAD_REMOTE_URI  phase 2: the Akkoma post to answer
# Prints one line: THREAD_JSON=<json of the post URIs>.
require "json"

marker = ENV.fetch("THREAD_MARKER")
phase = ENV.fetch("THREAD_PHASE")
tag_manager = ActivityPub::TagManager.instance

find_account = lambda do |username|
  Account.find_local(username) || raise("missing local account #{username}")
end

post = lambda do |username, text, parent|
  options = { text: text, visibility: "public" }
  options[:thread] = parent if parent
  PostStatusService.new.call(find_account.call(username), options)
end

out =
  case phase
  when "1"
    root = post.call("mpeer", "Conversation backfill root #{marker}", nil)
    first = post.call("mpeer2", "First reply #{marker}", root)
    blocked = post.call("mblocked", "Reply from an account the sidecar blocks #{marker}", root)
    under_blocked = post.call("mpeer2", "Answer under the blocked reply #{marker}", blocked)
    sibling = post.call("mpeer", "Sibling reply #{marker}", root)
    FavouriteService.new.call(find_account.call("mpeer2"), sibling)
    {
      root: tag_manager.uri_for(root),
      first: tag_manager.uri_for(first),
      blocked: tag_manager.uri_for(blocked),
      underBlocked: tag_manager.uri_for(under_blocked),
      sibling: tag_manager.uri_for(sibling),
    }
  when "2"
    remote_uri = ENV.fetch("THREAD_REMOTE_URI")
    remote = nil
    deadline = Time.now + 120
    until remote || Time.now > deadline
      remote = Status.find_by(uri: remote_uri)
      unless remote
        resolved = begin
          ResolveURLService.new.call(remote_uri)
        rescue StandardError => e
          warn "resolve #{remote_uri}: #{e.class}: #{e.message}"
          nil
        end
        remote = resolved if resolved.is_a?(Status)
      end
      sleep 2 unless remote
    end
    raise "Mastodon never saw #{remote_uri}" unless remote

    answer = post.call("mpeer", "Reply to the Akkoma post #{marker}", remote)
    delivered = post.call("interop", "Reply delivered to the sidecar #{marker}", answer)
    { answer: tag_manager.uri_for(answer), delivered: tag_manager.uri_for(delivered) }
  else
    raise "THREAD_PHASE must be 1 or 2"
  end

puts "THREAD_JSON=#{out.to_json}"
