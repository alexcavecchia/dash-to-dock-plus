with import <nixpkgs> {};
stdenv.mkDerivation {
    name = "dash-to-dock-plus";
    buildInputs = [ gnumake glib sassc ];
}
