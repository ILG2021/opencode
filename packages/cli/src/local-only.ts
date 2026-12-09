// Must stay the first import: it keeps in-process fetch, WebSocket and socket traffic on this machine, apart from the
// hosts the user listed in allowed-hosts.txt.
import { installNetworkPolicy } from "@opencode/util/network-policy"
import { installSocketPolicy, loadAllowedHosts } from "@opencode/util/network-policy-node"

loadAllowedHosts()
installNetworkPolicy()
installSocketPolicy()
